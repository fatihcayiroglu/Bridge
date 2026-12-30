// client/js/admin/role-names.ts
// The names the server uses for roles, rights and refusals (server/lib/platformRoles.ts), in the person's language.
import { t } from '../core/i18n/reactive.svelte.ts';

type Names = Readonly<Record<string, { labelKey: string }>>;

const ROLES: Names = {
  infrastructure: { labelKey: 'adm_role_infrastructure' },
  security: { labelKey: 'adm_role_security' },
  trust_safety: { labelKey: 'adm_role_trust_safety' },
  moderator: { labelKey: 'adm_role_moderator' },
  support: { labelKey: 'adm_role_support' },
  auditor: { labelKey: 'adm_role_auditor' },
};

const CAPABILITIES: Names = {
  'stats.read': { labelKey: 'adm_cap_stats_read' },
  'users.read': { labelKey: 'adm_cap_users_read' },
  'users.email': { labelKey: 'adm_cap_users_email' },
  'users.delete': { labelKey: 'adm_cap_users_delete' },
  'servers.read': { labelKey: 'adm_cap_servers_read' },
  'servers.delete': { labelKey: 'adm_cap_servers_delete' },
  'servers.feature': { labelKey: 'adm_cap_servers_feature' },
  'content.remove': { labelKey: 'adm_cap_content_remove' },
  'appeals.review': { labelKey: 'adm_cap_appeals_review' },
  'network.read': { labelKey: 'adm_cap_network_read' },
  'network.ban': { labelKey: 'adm_cap_network_ban' },
  'quarantine.read': { labelKey: 'adm_cap_quarantine_read' },
  'quarantine.delete': { labelKey: 'adm_cap_quarantine_delete' },
  'audit.read': { labelKey: 'adm_cap_audit_read' },
  'audit.verify': { labelKey: 'adm_cap_audit_verify' },
  'broadcast.send': { labelKey: 'adm_cap_broadcast_send' },
  'federation.read': { labelKey: 'adm_cap_federation_read' },
  'federation.write': { labelKey: 'adm_cap_federation_write' },
  'federation.keys': { labelKey: 'adm_cap_federation_keys' },
  'infrastructure.read': { labelKey: 'adm_cap_infrastructure_read' },
  'sso.read': { labelKey: 'adm_cap_sso_read' },
  'badges.award': { labelKey: 'adm_cap_badges_award' },
  'reaction_roles.manage': { labelKey: 'adm_cap_reaction_roles_manage' },
  'marketplace.moderate': { labelKey: 'adm_cap_marketplace_moderate' },
  'data_requests.handle': { labelKey: 'adm_cap_data_requests_handle' },
  'feedback.read': { labelKey: 'adm_cap_feedback_read' },
  'roles.read': { labelKey: 'adm_cap_roles_read' },
  'roles.manage': { labelKey: 'adm_cap_roles_manage' },
  'labs.manage': { labelKey: 'adm_cap_labs_manage' },
  'incidents.manage': { labelKey: 'adm_cap_incidents_manage' },
};

const REFUSALS: Names = {
  yourself: { labelKey: 'adm_role_err_yourself' },
  more_than_you_have: { labelKey: 'adm_role_err_more_than_you_have' },
  target_has_more: { labelKey: 'adm_role_err_target_has_more' },
  only_an_owner: { labelKey: 'adm_role_err_only_an_owner' },
  last_owner: { labelKey: 'adm_role_err_last_owner' },
  user_not_found: { labelKey: 'adm_role_err_user_not_found' },
  role_not_found: { labelKey: 'adm_role_err_role_not_found' },
  role_in_use: { labelKey: 'adm_role_err_role_in_use' },
  name_taken: { labelKey: 'adm_role_err_name_taken' },
};

/** A name this version does not know is shown as it is: a newer server may have more. */
function named(names: Names, id: string, otherwise = id): string {
  const option = Object.prototype.hasOwnProperty.call(names, id) ? names[id] : undefined;
  return option ? t(option.labelKey) : otherwise;
}

export const builtInRoleName = (id: string): string => named(ROLES, id);
export const capabilityName = (id: string): string => named(CAPABILITIES, id);

export async function refusalText(answer: Response): Promise<string> {
  const body = await answer.json().catch(() => null) as { error?: unknown } | null;
  return named(REFUSALS, String(body?.error), t('adm_op_failed'));
}
