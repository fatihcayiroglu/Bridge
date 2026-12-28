// server/lib/platformRoles.ts
//
// Who may do what on the whole installation. `users.isAdmin` is the PLATFORM OWNER: may do everything here, and is the
// only one who can make another owner. Everybody else has what their roles give and nothing more (migration 112).
//
// None of this opens an encrypted conversation. The server has no key for one, so there is no capability for it, and
// a role that has a capability this file does not know does not get it.

export const CAPABILITIES = [
  'stats.read',            // figures of the installation
  'users.read',            // list and search accounts, without e-mail addresses
  'users.email',           // see and search e-mail addresses
  'users.delete',
  'servers.read', 'servers.delete', 'servers.feature',
  'content.remove',        // uploads and podcast episodes of others, never the content of encrypted conversations
  'appeals.review',        // appeals against moderation in any community
  'network.read', 'network.ban',
  'quarantine.read', 'quarantine.delete',
  'audit.read', 'audit.verify',
  'broadcast.send',
  'federation.read', 'federation.write', 'federation.keys',
  'infrastructure.read',   // health, media servers, client errors, captcha
  'sso.read',
  'badges.award',
  'marketplace.moderate',
  'reaction_roles.manage', // rules for roles by reaction in any community
  'data_requests.handle',  // requests of people for their own data
  'feedback.read',         // feedback people sent, redacted (routes/feedback.ts)
  'roles.read', 'roles.manage',
  'labs.manage',           // switch a Labs feature off for everybody, and back (lib/labs/switches.ts)
  'incidents.manage',      // open incidents, write their updates and postmortems (routes/status.ts)
] as const;
export type Capability = typeof CAPABILITIES[number];

export const isCapability = (value: unknown): value is Capability => (CAPABILITIES as readonly unknown[]).includes(value);

/** The roles that come with Bridge. Only an owner changes who has them, unless somebody was given `roles.manage`. */
export const BUILT_IN_ROLES = Object.freeze({
  infrastructure: ['stats.read', 'infrastructure.read', 'federation.read', 'federation.write', 'labs.manage', 'incidents.manage'],
  security: ['stats.read', 'users.read', 'network.read', 'network.ban', 'audit.read', 'audit.verify', 'sso.read', 'federation.read', 'federation.keys', 'quarantine.read', 'roles.read'],
  trust_safety: ['stats.read', 'users.read', 'users.email', 'users.delete', 'servers.read', 'servers.delete', 'content.remove', 'appeals.review', 'network.read', 'network.ban', 'quarantine.read', 'quarantine.delete', 'marketplace.moderate'],
  moderator: ['users.read', 'servers.read', 'content.remove', 'appeals.review', 'quarantine.read', 'marketplace.moderate'],
  support: ['users.read', 'users.email', 'servers.read', 'data_requests.handle', 'feedback.read'],
  auditor: ['stats.read', 'servers.read', 'audit.read', 'audit.verify', 'roles.read', 'network.read', 'federation.read', 'infrastructure.read'],
} as const satisfies Record<string, readonly Capability[]>);
export type BuiltInRole = keyof typeof BUILT_IN_ROLES;
export const isBuiltInRole = (id: string): id is BuiltInRole => Object.prototype.hasOwnProperty.call(BUILT_IN_ROLES, id);

export interface Authority { userId: string; owner: boolean; capabilities: ReadonlySet<Capability>; roles: string[] }

export const may = (who: Pick<Authority, 'owner' | 'capabilities'>, capability: Capability): boolean =>
  who.owner || who.capabilities.has(capability);

export type RoleRefusal = 'missing_capability' | 'yourself' | 'more_than_you_have' | 'target_has_more' | 'only_an_owner' | 'last_owner';

const covers = (who: Authority, wanted: Iterable<Capability>): boolean => who.owner || [...wanted].every((one) => who.capabilities.has(one));

/**
 * Whether `actor` may give a role with these capabilities to `target`, or take it away.
 * Nobody changes their own roles, hands out what they do not have, or touches somebody who has more than they do.
 */
export function refuseGrant(actor: Authority, target: Authority, role: Iterable<Capability>): RoleRefusal | null {
  if (!may(actor, 'roles.manage')) return 'missing_capability';
  if (actor.userId === target.userId) return 'yourself';
  if (!covers(actor, role)) return 'more_than_you_have';
  if (target.owner && !actor.owner) return 'target_has_more';
  if (!covers(actor, target.capabilities)) return 'target_has_more';
  return null;
}

/** Whether `actor` may create or change a role of their own making. `before`: what it gave until now. */
export function refuseRoleChange(actor: Authority, roleId: string | null, before: Iterable<Capability>, after: Iterable<Capability>): RoleRefusal | null {
  if (!may(actor, 'roles.manage')) return 'missing_capability';
  // Changing a role one has is giving something to oneself.
  if (roleId !== null && !actor.owner && actor.roles.includes(roleId)) return 'yourself';
  return covers(actor, before) && covers(actor, after) ? null : 'more_than_you_have';
}

/** Whether `actor` may make somebody an owner or end that. An installation always keeps one. */
export function refuseOwnerChange(actor: Authority, target: Authority, makeOwner: boolean, owners: number): RoleRefusal | null {
  if (!actor.owner) return 'only_an_owner';
  if (actor.userId === target.userId) return 'yourself';
  return !makeOwner && target.owner && owners <= 1 ? 'last_owner' : null;
}
