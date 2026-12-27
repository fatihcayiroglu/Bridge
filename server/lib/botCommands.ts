import { hasPermission } from './permissions';
import { PERMS } from './permissionMaskInvariant';
import type { CommandKind, CommandRule } from '../db/repositories/BotRepository';

/** The permission of the server a member needs for a command, by its name, e.g. `BAN_MEMBERS`. */
export type CommandPermission = keyof typeof PERMS;

export interface BotSlashCommandMetadata {
  name: string;
  description: string;
  usage: string;
  /** Left out: everybody who may use the commands of bots. */
  permission?: CommandPermission;
}

export interface BotContextCommandMetadata {
  name: string;
  type: 'USER_COMMAND' | 'MESSAGE_COMMAND';
  description: string;
  permission?: CommandPermission;
}

const SLASH_NAME_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_COMMANDS = 100;

const isCommandPermission = (value: unknown): value is CommandPermission =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(PERMS, value);

/**
 * Whether somebody with these permissions may use a command. Asked by the server for every invocation, because a bot is
 * not told what the caller may do. A stored permission nobody knows lets nobody through.
 */
export function mayUseCommand(permissions: number, command: Record<string, unknown>, rules: readonly CommandRule[] | undefined, kind: CommandKind): boolean {
  if (!hasPermission(permissions, PERMS.USE_BOT_COMMANDS)) return false;
  return askedFor(command, rules, kind).every((one) => isCommandPermission(one) && hasPermission(permissions, PERMS[one]));
}

/** What the bot asks for and what the community asks for: both count. */
export function askedFor(command: Record<string, unknown>, rules: readonly CommandRule[] | undefined, kind: CommandKind): unknown[] {
  const name = String(command.name ?? '');
  const rule = rules?.find((one) => one.kind === kind && one.name === name);
  return [command.permission, rule?.permission].filter((one) => one != null);
}

export const parseCommandPermission = (value: unknown): CommandPermission | null => (isCommandPermission(value) ? value : null);

/**
 * Names under which bots usually change a community or its people. A bot from before commands could ask for a permission
 * registers such a command without one: it goes on working, the author and the staff of the community are told.
 */
const ADMINISTRATIVE: readonly [RegExp, CommandPermission][] = [
  [/^(un|soft|temp|mass)?ban(s|list)?$/, 'BAN_MEMBERS'],
  [/^(mass)?kick$/, 'KICK_MEMBERS'],
  [/^(un|temp)?(mute|timeout|jail|silence)$|^(un)?warn(ing)?$|^sustur$|^uyar$/, 'TIMEOUT_MEMBERS'],
  [/^(purge|prune|clear|nuke|clean(up)?|temizle)$/, 'MANAGE_MESSAGES'],
  [/^(add|give|take|remove|set)?-?_?roles?$/, 'MANAGE_ROLES'],
  [/^(un)?lock(down)?$|^slow(mode)?$/, 'MANAGE_CHANNELS'],
  [/^(config|settings|setup|admin|automod)$/, 'MANAGE_SERVER'],
];
/** The permission a command most likely needs, when neither the bot nor the community asks for one. */
export function suggestedPermission(command: Record<string, unknown>, rules: readonly CommandRule[] | undefined, kind: CommandKind): CommandPermission | null {
  if (askedFor(command, rules, kind).length) return null;
  const name = String(command.name ?? '').toLowerCase().trim();
  return ADMINISTRATIVE.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

function objectArray(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value) || value.length > MAX_COMMANDS) return null;
  const out: Record<string, unknown>[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    out.push(entry as Record<string, unknown>);
  }
  return out;
}

export function normalizeSlashCommands(value: unknown): BotSlashCommandMetadata[] | null {
  const entries = objectArray(value);
  if (!entries) return null;
  const seen = new Set<string>();
  const out: BotSlashCommandMetadata[] = [];
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || !SLASH_NAME_RE.test(entry.name)) return null;
    const name = entry.name.toLowerCase();
    if (seen.has(name)) return null;
    seen.add(name);
    if (entry.description != null && typeof entry.description !== 'string') return null;
    if (entry.usage != null && typeof entry.usage !== 'string') return null;
    const description = String(entry.description ?? '').trim();
    const usage = String(entry.usage ?? '').trim();
    if (description.length > 100 || usage.length > 200) return null;
    if (entry.permission != null && !isCommandPermission(entry.permission)) return null;
    out.push({ name, description, usage, ...(entry.permission != null ? { permission: entry.permission } : {}) });
  }
  return out;
}

export function normalizeContextCommands(value: unknown): BotContextCommandMetadata[] | null {
  const entries = objectArray(value);
  if (!entries) return null;
  const seen = new Set<string>();
  const out: BotContextCommandMetadata[] = [];
  for (const entry of entries) {
    if (typeof entry.name !== 'string') return null;
    const name = entry.name.trim();
    if (!name || name.length > 32 || seen.has(name)) return null;
    seen.add(name);
    if (entry.type !== 'USER_COMMAND' && entry.type !== 'MESSAGE_COMMAND') return null;
    if (entry.description != null && typeof entry.description !== 'string') return null;
    const description = String(entry.description ?? '').trim();
    if (description.length > 100) return null;
    if (entry.permission != null && !isCommandPermission(entry.permission)) return null;
    out.push({ name, type: entry.type, description, ...(entry.permission != null ? { permission: entry.permission } : {}) });
  }
  return out;
}

/** Persisted JSONB may be a parsed array or a legacy JSON string. Corruption is fail-closed. */
export function readPersistedCommandArray(value: unknown): Record<string, unknown>[] {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry));
  } catch {
    return [];
  }
}
