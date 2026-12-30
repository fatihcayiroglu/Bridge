// server/lib/reactionRoles.ts
//
// Roles that people take and give back with a reaction to a message. The rules are kept per message; what a click does
// is decided here, for the socket and for HTTP.
//
// Such a role is open to everybody who sees the message, so:
//   - it may not carry any right over other people or over the community, neither when the rule is made nor when it is used;
//   - whoever made the rule must still be allowed to give that role; otherwise the rule rests;
//   - what counts is what the database says under the lock of the membership, so clicks at the same time end in one state.

import type { HandlerServer } from '../socket/handler-contracts';
import type { ReactionRole } from '../db/repositories/types/entities';
import { Auth, Channels, Messages, ReactionRoles, Roles, Servers } from '../db/repositories';
import { countInWindow } from '../socket/socketRateLimit';
import { hasCapabilitySafe } from './adminAuthority';
import { recheckLiveAccess } from './liveAccessRecheck';
import logger from './logger';
import { invalidatePerms } from './permCache';
import { invalidateChannelMessages } from './messageCache';
import { canManageRole, DEFAULT_PERMISSIONS, hasPermission, PERMS, resolvePermissions } from './permissions';

/** Longest reaction the server takes; a family or a flag of a region is more than ten UTF-16 units. */
export const MAX_REACTION_EMOJI = 32;
export const MAX_RULES_PER_SERVER = 200;
const CHANGES_PER_MINUTE = 20;

const OVER_OTHERS = PERMS.ADMINISTRATOR | PERMS.MANAGE_CHANNELS | PERMS.MANAGE_ROLES | PERMS.MANAGE_SERVER | PERMS.KICK_MEMBERS
  | PERMS.BAN_MEMBERS | PERMS.MANAGE_MEMBERS | PERMS.TIMEOUT_MEMBERS | PERMS.MANAGE_MESSAGES | PERMS.MENTION_EVERYONE
  | PERMS.MUTE_MEMBERS | PERMS.DEAFEN_MEMBERS | PERMS.MOVE_MEMBERS | PERMS.MANAGE_WEBHOOKS;

/** Whether everybody may take this role by themselves. Rights that cannot be read are rights over others. */
export function openToAll(role: { permissions?: unknown } | null | undefined): boolean {
  const mask = Number(role?.permissions ?? Number.NaN);
  return Number.isSafeInteger(mask) && mask >= 0 && (mask & OVER_OTHERS) === 0;
}

/**
 * Somebody without a role has the default rights; with roles they have those of the roles and nothing else. So a role
 * without rights, taken as the first one, would shut its owner out, and they could not even give it back.
 */
const TO_RETURN = PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY | PERMS.ADD_REACTIONS;
export function shutsOut(rightsOf: ReadonlyMap<string, number>, has: readonly string[], { add, remove }: Settled): boolean {
  if (!add.length) return false;
  const base = (ids: readonly string[]): number => (ids.length ? ids.reduce((all, id) => all | (rightsOf.get(id) ?? 0), 0) : DEFAULT_PERMISSIONS);
  return (base(has) & ~base([...has.filter((id) => !remove.includes(id)), ...add]) & TO_RETURN) !== 0;
}
/** Whether members without another role cannot take this one; shown to whoever looks after the rules. */
export const needsAnotherRole = (role: { permissions?: unknown } | null | undefined): boolean => (Number(role?.permissions ?? 0) & TO_RETURN) !== TO_RETURN;

/** The same picture with and without the variation selector: keyboards differ in what they send. */
const plain = (emoji: string): string => emoji.replace(/\uFE0F/g, '');
export const sameEmoji = (a: string, b: string): boolean => plain(a) === plain(b);

export type Rule = Pick<ReactionRole, 'emoji' | 'roleId'> & { exclusive?: boolean };
export type Reactions = Record<string, string[]>;
export interface Settled { add: string[]; remove: string[]; drop: string[] }

/**
 * What follows from `userId` having changed their reaction `emoji`. Only rules about that emoji act: a role that a
 * moderator gave stays when its owner clicks something else.
 * Taking an exclusive role gives back the other exclusive roles of the message, and their reactions (`drop`).
 */
export function settle(rules: readonly Rule[], reactions: Reactions, emoji: string, userId: string, has: readonly string[]): Settled {
  const chosen = (one: string): boolean => Object.entries(reactions).some(([key, users]) => sameEmoji(key, one) && users.includes(userId));
  const mine = rules.filter((rule) => sameEmoji(rule.emoji, emoji));
  if (!mine.length) return { add: [], remove: [], drop: [] };
  if (!chosen(emoji)) {
    // Another reaction of theirs may give the same role.
    const kept = new Set(rules.filter((rule) => chosen(rule.emoji)).map((rule) => rule.roleId));
    return { add: [], remove: [...new Set(mine.map((rule) => rule.roleId))].filter((id) => has.includes(id) && !kept.has(id)), drop: [] };
  }
  const wanted = new Set(mine.map((rule) => rule.roleId));
  const others = mine.some((rule) => rule.exclusive) ? rules.filter((rule) => rule.exclusive && !sameEmoji(rule.emoji, emoji)) : [];
  return {
    add: [...wanted].filter((id) => !has.includes(id)),
    remove: [...new Set(others.map((rule) => rule.roleId))].filter((id) => has.includes(id) && !wanted.has(id)),
    drop: Object.keys(reactions).filter((key) => reactions[key]!.includes(userId) && others.some((rule) => sameEmoji(rule.emoji, key))),
  };
}

/** Whether the rule may give its role now: its author still could, and the role still is one for everybody. */
export async function ruleWorks(rule: ReactionRole): Promise<boolean> {
  const [author, serverId, roleId] = [String(rule.createdBy ?? ''), String(rule.serverId), String(rule.roleId)];
  if (!author || !openToAll(await Roles.findByIdAndServer(roleId, serverId) as { permissions?: unknown } | null)) return false;
  if (rule.byPlatform) return hasCapabilitySafe(author, 'reaction_roles.manage');
  return await canManageRole(author, roleId, serverId)
    && hasPermission(await resolvePermissions(author, serverId).catch(() => 0), PERMS.MANAGE_ROLES);
}

/** How a rule stands, for whoever looks after it. */
export async function ruleState(rule: ReactionRole): Promise<{ works: boolean; needsAnotherRole: boolean }> {
  return { works: await ruleWorks(rule), needsAnotherRole: needsAnotherRole(await Roles.findByIdAndServer(String(rule.roleId), String(rule.serverId)) as { permissions?: unknown } | null) };
}

interface Target { _id: string; serverId: string; channelId: string }
const rulesOf = async (message: Target): Promise<ReactionRole[]> =>
  (await ReactionRoles.findByMessage(message._id)).filter((rule) => rule.serverId === message.serverId && rule.channelId === message.channelId);

/** Before a reaction is taken: somebody who switches roles without end is refused the reaction, so that both stay alike. */
export async function tooManyRoleChanges(message: Target, emoji: string, userId: string): Promise<boolean> {
  if (!(await rulesOf(message)).some((rule) => sameEmoji(rule.emoji, emoji))) return false;
  return await countInWindow(`reaction-role:${userId}`, 60_000) > CHANGES_PER_MINUTE;
}

/**
 * After the reaction is stored. Gives and takes the roles, tells the person, and answers with the reactions as they are
 * now if an exclusive choice dropped others, else null. The reaction itself stands whatever happens here.
 */
export async function applyReactionRoles(io: HandlerServer | null | undefined, message: Target, emoji: string, userId: string): Promise<Reactions | null> {
  try {
    const rules = await rulesOf(message);
    if (!rules.some((rule) => sameEmoji(rule.emoji, emoji))) return null;
    const working = (await Promise.all(rules.map(async (rule) => (await ruleWorks(rule) ? rule : null)))).filter((rule) => rule !== null);
    const { serverId } = message;
    const [server, roles] = await Promise.all([Servers.findById(serverId), Roles.findWhere({ serverId })]);
    const rightsOf = new Map((roles as unknown as Array<{ _id: string; permissions: unknown }>).map((role) => [String(role._id), Number(role.permissions) || 0]));
    const isOwner = (server as { ownerId?: string } | null)?.ownerId === userId;
    const outcome = await ReactionRoles.applyChoice(message, userId, (reactions, has) => {
      const next = settle(working, reactions, emoji, userId, has);
      return !isOwner && shutsOut(rightsOf, has, next) ? { add: [], remove: [], drop: [] } : next;
    },
      async (client, { add, remove }) => {
        // One after the other: each is sealed over the one before.
        for (const [action, targetId] of [...add.map((id) => ['REACTION_ROLE_GIVEN', id] as const), ...remove.map((id) => ['REACTION_ROLE_TAKEN', id] as const)]) {
          await Auth.insertAuditLog({
            serverId, channelId: message.channelId, actorId: userId, action, targetId, detail: JSON.stringify({ messageId: message._id, emoji }),
          }, client);
        }
      });
    if (!outcome) return null;
    if (outcome.add.length || outcome.remove.length) {
      invalidatePerms(serverId, userId);
      recheckLiveAccess(serverId, { userId }); // A channel may deny the new role, or have been open only for the old one.
    }
    for (const roleId of outcome.add) io?.to(`user:${userId}`).emit('role:granted', { serverId, roleId, emoji });
    for (const roleId of outcome.remove) io?.to(`user:${userId}`).emit('role:revoked', { serverId, roleId, emoji });
    if (!outcome.drop.length) return null;
    await invalidateChannelMessages(message.channelId);
    return outcome.reactions;
  } catch (err) {
    logger.warn({ event: 'reaction_role.failed', err: (err as Error).message, messageId: message._id }, 'Reaction role not applied');
    return null;
  }
}

export interface RuleInput { channelId: string; messageId: string; emoji: string; roleId: string; exclusive: boolean }
export type Refused = { status: number; error: string };

export function parseRule(body: unknown): RuleInput | null {
  const { channelId, messageId, emoji, roleId, exclusive = false } = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const named = [channelId, messageId, emoji, roleId];
  if (!named.every((value): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= 128)) return null;
  if (typeof exclusive !== 'boolean' || (emoji as string).trim().length > MAX_REACTION_EMOJI) return null;
  return { channelId: named[0]!, messageId: named[1]!, emoji: named[2]!.trim(), roleId: named[3]!, exclusive };
}

/** What has to hold for a rule whoever makes it: everything it names belongs to this community, and the role is for everybody. */
export async function refuseRule(serverId: string, input: RuleInput): Promise<Refused | null> {
  if (!await Channels.findByIdAndServer(input.channelId, serverId)) return { status: 404, error: 'Channel not found in this server' };
  const message = await Messages.findById(input.messageId);
  if (!message || message.deletedAt || String(message.channelId) !== input.channelId || String(message.serverId) !== serverId) {
    return { status: 404, error: 'Message not found in this channel' };
  }
  const role = await Roles.findByIdAndServer(input.roleId, serverId);
  if (!role) return { status: 404, error: 'Role not found in this server' };
  if (!openToAll(role as { permissions?: unknown })) return { status: 403, error: 'role_has_rights_over_others' };
  if (await ReactionRoles.countByServer(serverId) >= MAX_RULES_PER_SERVER) return { status: 409, error: 'too_many_rules' };
  return null;
}

export const noteRule = (rule: Pick<ReactionRole, 'serverId' | 'channelId' | 'messageId' | 'emoji' | 'roleId'> & { exclusive?: boolean }, actorId: string, action: string, byPlatform: boolean) =>
  Auth.insertAuditLog({
    serverId: rule.serverId, channelId: rule.channelId, actorId, action, targetId: rule.roleId,
    detail: JSON.stringify({ messageId: rule.messageId, emoji: rule.emoji, exclusive: rule.exclusive === true, ...(byPlatform ? { byPlatform } : {}) }),
  });
