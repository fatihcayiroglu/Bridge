// client/js/core/marketplace/packages.ts — packages of the marketplace (server/routes/marketplace.ts, docs/MARKETPLACE.md):
// what they are, their words, and the check of their signature. The browser checks for itself what it is going to use.

import { t } from '../i18n/index.ts';
import { signedBy } from './signature.ts';

export const KINDS = ['theme', 'plugin', 'game', 'template'] as const;
export type Kind = typeof KINDS[number];

export interface Listed {
  id: string; kind: Kind; version: string; name: string; summary: string; category: string; tags: string[]; license: string;
  permissions: string[]; clients: string[]; featured: boolean; installs: number; incompatible: string[]; updatedAt?: number;
  publisher: { handle: string; name: string; verified: boolean; domain: string | null };
  /** Out of the package itself: the colours of a theme, the channels of a template. */
  preview?: { look?: unknown; icon?: string; channels?: Array<{ name: string; type: string }>; count?: number } | null;
}
export interface Detail extends Listed {
  description: string; changelog: string; homepage: string | null; source: string | null; publicKey: string; state: string; reason?: string | null;
  requires?: { bridge?: string; before?: string };
}
export interface Install {
  id: string; packageId: string; kind: Kind; version: string; name: string; permissions: string[]; serverId: string | null;
  blocked: string | null; update: string | null; incompatible: string[];
}
export interface Download { id: string; version: string; digest: string; signature: string; publicKey: string; package: string }

const KIND_LABELS: Readonly<Record<string, { labelKey: string }>> = {
  theme: { labelKey: 'mkt_kind_theme' }, plugin: { labelKey: 'mkt_kind_plugin' }, game: { labelKey: 'mkt_kind_game' }, template: { labelKey: 'mkt_kind_template' },
};
const CATEGORIES: Readonly<Record<string, { labelKey: string }>> = {
  dark: { labelKey: 'mkt_cat_dark' }, light: { labelKey: 'mkt_cat_light' }, contrast: { labelKey: 'mkt_cat_contrast' },
  colorful: { labelKey: 'mkt_cat_colorful' }, minimal: { labelKey: 'mkt_cat_minimal' }, other: { labelKey: 'mkt_cat_other' },
  moderation: { labelKey: 'mkt_cat_moderation' }, welcome: { labelKey: 'mkt_cat_welcome' }, fun: { labelKey: 'mkt_cat_fun' },
  tools: { labelKey: 'mkt_cat_tools' }, integration: { labelKey: 'mkt_cat_integration' }, action: { labelKey: 'mkt_cat_action' },
  adventure: { labelKey: 'mkt_cat_adventure' }, board: { labelKey: 'mkt_cat_board' }, cards: { labelKey: 'mkt_cat_cards' },
  puzzle: { labelKey: 'mkt_cat_puzzle' }, racing: { labelKey: 'mkt_cat_racing' }, role: { labelKey: 'mkt_cat_role' },
  simulation: { labelKey: 'mkt_cat_simulation' }, sports: { labelKey: 'mkt_cat_sports' }, strategy: { labelKey: 'mkt_cat_strategy' },
  community: { labelKey: 'mkt_cat_community' }, gaming: { labelKey: 'mkt_cat_gaming' }, education: { labelKey: 'mkt_cat_education' },
  work: { labelKey: 'mkt_cat_work' }, creative: { labelKey: 'mkt_cat_creative' }, technology: { labelKey: 'mkt_cat_technology' },
};
const STATES: Readonly<Record<string, { labelKey: string }>> = {
  pending: { labelKey: 'mkt_state_pending' }, approved: { labelKey: 'mkt_state_approved' }, rejected: { labelKey: 'mkt_state_rejected' },
  revoked: { labelKey: 'mkt_state_revoked' }, withdrawn: { labelKey: 'mkt_state_withdrawn' }, listed: { labelKey: 'mkt_state_listed' },
};
export const REPORT_REASONS = [
  { id: 'malicious', labelKey: 'mkt_reason_malicious' }, { id: 'broken', labelKey: 'mkt_reason_broken' }, { id: 'copied', labelKey: 'mkt_reason_copied' },
  { id: 'offensive', labelKey: 'mkt_reason_offensive' }, { id: 'misleading', labelKey: 'mkt_reason_misleading' }, { id: 'other', labelKey: 'mkt_reason_other' },
];
const own = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined);
const worded = (map: Readonly<Record<string, { labelKey: string }>>, key: string): string => { const option = own(map, key); return option ? t(option.labelKey) : key; };
export const kindLabel = (kind: string): string => worded(KIND_LABELS, kind);
export const categoryLabel = (category: string): string => worded(CATEGORIES, category);
export const stateLabel = (state: string): string => worded(STATES, state);
export const reasonLabel = (reason: string): string => { const option = REPORT_REASONS.find(({ id }) => id === reason); return option ? t(option.labelKey) : reason; };

/** Something the person should be told, in their language. */
export class PackageProblem extends Error {}

const PERMISSIONS: Readonly<Record<string, { labelKey: string }>> = {
  'messages:read': { labelKey: 'mkt_perm_messages_read' }, 'messages:send': { labelKey: 'mkt_perm_messages_send' },
  'messages:delete': { labelKey: 'mkt_perm_messages_delete' }, 'members:read': { labelKey: 'mkt_perm_members_read' },
  'roles:assign': { labelKey: 'mkt_perm_roles_assign' }, 'presence:write': { labelKey: 'mkt_perm_presence_write' },
  'voice:party': { labelKey: 'mkt_perm_voice_party' },
};
export function permissionLabel(name: string): string {
  const option = own(PERMISSIONS, name);
  return option ? t(option.labelKey) : t('mkt_perm_unknown', undefined, { name });
}

const REASONS: Readonly<Record<string, { labelKey: string }>> = {
  needs_newer_bridge: { labelKey: 'mkt_err_newer_bridge' }, needs_older_bridge: { labelKey: 'mkt_err_older_bridge' },
  unknown_server_version: { labelKey: 'mkt_err_older_bridge' }, plugins_off: { labelKey: 'mkt_err_plugins_off' }, games_off: { labelKey: 'mkt_err_games_off' },
  other_client: { labelKey: 'mkt_err_other_client' },
};
/** Why this package cannot be used here; empty where it can. */
export const obstacles = (one: Pick<Listed, 'incompatible' | 'clients'>): string[] =>
  [...one.incompatible, ...(one.clients.length && !one.clients.includes('web') ? ['other_client'] : [])]
    .map((why) => { const option = own(REASONS, why); return option ? t(option.labelKey) : why; });

/** What a package needs, in words. */
export const needs = ({ requires }: Pick<Detail, 'requires'>): string[] => {
  const all = [requires?.bridge ? t('mkt_from', undefined, { version: requires.bridge }) : '', requires?.before ? t('mkt_before', undefined, { version: requires.before }) : ''].filter(Boolean);
  return all.length ? all : [t('mkt_any_bridge')];
};
const CLIENTS: Readonly<Record<string, { labelKey: string }>> = { web: { labelKey: 'mkt_client_web' }, native: { labelKey: 'mkt_client_native' } };
export const clientLabels = (clients: readonly string[]): string[] => (clients.length ? clients : ['web', 'native']).map((one) => worded(CLIENTS, one));

const REFUSALS: Readonly<Record<string, { labelKey: string }>> = {
  not_available: { labelKey: 'mkt_err_not_available' }, not_found: { labelKey: 'mkt_err_not_available' }, not_what_was_signed: { labelKey: 'mkt_err_signature' },
  older_version: { labelKey: 'mkt_err_older_version' }, too_many: { labelKey: 'mkt_err_too_many' }, signature_invalid: { labelKey: 'mkt_err_signature' },
  proof_invalid: { labelKey: 'mkt_err_proof' }, handle_taken: { labelKey: 'mkt_err_handle' }, handle_cannot_change: { labelKey: 'mkt_err_handle' },
  key_not_found_at_domain: { labelKey: 'mkt_err_domain' }, version_not_newer: { labelKey: 'mkt_err_not_newer' }, id_of_somebody_else: { labelKey: 'mkt_err_handle' },
  own_package: { labelKey: 'mkt_adm_own' }, not_waiting: { labelKey: 'mkt_adm_changed' }, something_else: { labelKey: 'mkt_adm_changed' },
  executable_bot_unavailable: { labelKey: 'mkt_adm_bot_unavailable' },
};
/** What the server said against it, or null when it is nothing particular to packages. */
export function refusal(body: { error?: unknown; reasons?: unknown; problems?: unknown }): string | null {
  const code = String(body.error);
  if (code === 'incompatible' && Array.isArray(body.reasons)) return obstacles({ incompatible: body.reasons.map(String), clients: [] }).join(' · ');
  if (code === 'package_invalid' && Array.isArray(body.problems)) return t('mkt_err_invalid', undefined, { why: body.problems.slice(0, 5).map(String).join('; ') });
  const option = own(REFUSALS, code);
  return option ? t(option.labelKey) : null;
}

/** The package, when its publisher signed exactly this. Throws PackageProblem otherwise; where it cannot be checked it is not used. */
export async function checked(got: Download, expected: { id: string; publicKey: string }): Promise<Record<string, unknown>> {
  const valid = await signedBy(got.publicKey, `bridge-package/v1\n${got.package}`, got.signature);
  if (valid === null) throw new PackageProblem(t('mkt_err_no_crypto'));
  const doc = valid && got.publicKey === expected.publicKey ? JSON.parse(got.package) as Record<string, unknown> : null;
  if (!doc || doc.id !== expected.id || doc.version !== got.version) throw new PackageProblem(t('mkt_err_signature'));
  return doc;
}
