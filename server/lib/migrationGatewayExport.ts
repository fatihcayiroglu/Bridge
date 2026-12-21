// P8-11: Bridge portable community export -> Matrix-style room events / IRC-style
// log. Pure and offline. Built on the P7 C2 structure and permission manifests,
// which are re-validated here. Message history is an optional, explicit input and
// leaves only when moderation state AND author consent both allow it.
import {
  validatePortableCommunityStructure,
} from './portableCommunityValidation';
import { validatePortableCommunityPermissionManifest } from './portableCommunityPermissionsValidation';
import { inspectPortableCommunityManifestPair } from './portableCommunityPair';
import { PERMS } from './permissionMaskInvariant';
import { channelExpiryStatus } from './channelExpiry';
import { parsePersistedNonNegativeInteger } from './persistedInteger';
import { decodeStoredMessageText, RAW_TEXT_FORMAT } from './storedText';
import {
  GATEWAY_IRC_FORMAT, GATEWAY_LIMITS, GATEWAY_MATRIX_FORMAT, GATEWAY_PLACEHOLDER_DOMAIN,
  GATEWAY_REDACTED_MXID, GATEWAY_REDACTED_NICK, GatewayError,
  cleanText, matrixLevelForRolePermissions, negotiateGatewayVersion, refuse,
  resolveIdentityLinks, shortHash, singleLine,
  type GatewayNetwork, type IdentityLink,
} from './migrationGatewayCommon';

export interface GatewayHistoryChannel {
  channelId: string;
  e2ee: boolean;
  expiresAt: unknown;
}

export interface GatewayHistory {
  /** Message rows in any channel not listed here are excluded (fail closed). */
  channels: readonly GatewayHistoryChannel[];
  messages: ReadonlyArray<Record<string, unknown>>;
  /** Accounts that explicitly consented to this export. Everyone else is redacted. */
  consentedAuthorIds: readonly string[];
}

export interface GatewayExportInput {
  structure: unknown;
  permissions?: unknown;
  history?: GatewayHistory;
  links?: readonly IdentityLink[];
  /** One version number, or the list the receiving tool understands. */
  formatVersion: unknown;
  now?: number;
}

export interface GatewayExportReport {
  messages: number;
  redactedNoConsent: number;
  excluded: {
    deleted: number; hidden: number; expired: number; encrypted: number;
    unsupported: number; unknownChannel: number;
  };
  omittedChannels: number;
}

interface ExportMessage {
  eventId: string;
  channelId: string;
  at: number;
  /** null = the author did not consent: no identity and no content. */
  author: { userId: string; displayName: string } | null;
  text: string;
}

type Structure = ReturnType<typeof validatePortableCommunityStructure>;
type Manifest = ReturnType<typeof validatePortableCommunityPermissionManifest>;

const MAX_DATE_MS = 8_640_000_000_000_000;
const TEXT_TYPES = new Set(['', 'text', 'normal', 'default', 'reply']);

/** Anything other than an explicit "not set" counts as set. */
function flagged(value: unknown): boolean {
  return !(value === undefined || value === null || value === false || value === 0);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/** Mentions would name people who never agreed to appear in the file. */
function withoutMentions(text: string): string {
  return text.replace(/<@[!&]?[^>\s]{1,256}>/g, '@[mention]')
    .replace(/(^|[^\p{L}\p{N}_])@(?!everyone\b|here\b|\[mention\])[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu, '$1@[mention]');
}

function intake(input: GatewayExportInput) {
  const version = negotiateGatewayVersion(input.formatVersion);
  let structure: Structure;
  let manifest: Manifest | null = null;
  try {
    structure = validatePortableCommunityStructure(input.structure);
    if (input.permissions !== undefined) {
      manifest = validatePortableCommunityPermissionManifest(input.permissions);
      inspectPortableCommunityManifestPair(structure, manifest);
    }
  } catch {
    return refuse();
  }
  if (structure.channels.length > GATEWAY_LIMITS.maxRooms) return refuse('GATEWAY_LIMIT_EXCEEDED');
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) return refuse();
  return { version, structure, manifest, now };
}

function collectHistory(structure: Structure, history: GatewayHistory | undefined, now: number) {
  const report: GatewayExportReport = {
    messages: 0,
    redactedNoConsent: 0,
    excluded: { deleted: 0, hidden: 0, expired: 0, encrypted: 0, unsupported: 0, unknownChannel: 0 },
    omittedChannels: 0,
  };
  const omitted = new Set<string>();
  const messages: ExportMessage[] = [];
  if (!history) return { messages, omitted, report };
  if (!Array.isArray(history.messages) || history.messages.length > GATEWAY_LIMITS.maxEvents ||
      !Array.isArray(history.channels) || !Array.isArray(history.consentedAuthorIds)) {
    return refuse('GATEWAY_LIMIT_EXCEEDED');
  }

  const known = new Set(structure.channels.map(c => c.sourceId));
  const states = new Map<string, 'open' | 'encrypted' | 'expired'>();
  for (const channel of history.channels) {
    const { channelId } = channel;
    if (!known.has(channelId)) continue;
    let state: 'open' | 'encrypted' | 'expired';
    try {
      // A channel with ANY lifetime is ephemeral: a copy would outlive it.
      state = channelExpiryStatus(channel.expiresAt, now) !== 'permanent'
        ? 'expired' : channel.e2ee === false ? 'open' : 'encrypted';
    } catch {
      state = 'expired';
    }
    // A duplicate metadata row cannot relax encryption or lifetime restrictions.
    const previous = states.get(channelId);
    if (previous === 'expired' || (previous === 'encrypted' && state === 'open')) continue;
    states.set(channelId, state);
    if (state === 'expired') omitted.add(channelId);
  }
  report.omittedChannels = omitted.size;

  const consented = new Set(history.consentedAuthorIds);
  const seen = new Set<string>();
  const sourceId = structure.community.sourceServerId;
  for (const row of history.messages) {
    const channelId = typeof row.channelId === 'string' ? row.channelId : '';
    const state = states.get(channelId);
    if (!known.has(channelId) || !state) { report.excluded.unknownChannel++; continue; }
    if (flagged(row.deletedAt) || flagged(row.deleted)) { report.excluded.deleted++; continue; }
    if (flagged(row.hidden) || flagged(row.hiddenAt) || flagged(row.autoModAlert) ||
        present(row.flaggedMsgId) ||
        (present(row.moderationState) && row.moderationState !== 'visible')) {
      report.excluded.hidden++;
      continue;
    }
    if (state === 'expired' || present(row.expiresAt)) { report.excluded.expired++; continue; }
    if (state === 'encrypted' || row.type === 'e2ee' || flagged(row.isEncrypted) ||
        present(row.encryptedContent)) {
      report.excluded.encrypted++;
      continue;
    }
    const messageId = typeof row._id === 'string' ? row._id : '';
    const type = row.type === undefined || row.type === null ? '' : row.type;
    let at = -1;
    try {
      at = parsePersistedNonNegativeInteger(row.createdAt, 'message time');
    } catch {
      // counted as unsupported below
    }
    const raw = row.contentFormat === RAW_TEXT_FORMAT
      ? (typeof row.content === 'string' ? row.content : '')
      : decodeStoredMessageText(row.content);
    const text = withoutMentions(cleanText(raw, GATEWAY_LIMITS.maxTextLength));
    if (!messageId || seen.has(messageId) || typeof type !== 'string' || !TEXT_TYPES.has(type) ||
        at < 0 || at > MAX_DATE_MS || !text.trim()) {
      report.excluded.unsupported++;
      continue;
    }
    seen.add(messageId);
    const userId = typeof row.userId === 'string' ? row.userId : '';
    const mayAppear = userId !== '' && consented.has(userId);
    if (mayAppear) report.messages++;
    else report.redactedNoConsent++;
    messages.push({
      eventId: shortHash(sourceId, channelId, messageId),
      channelId,
      at,
      author: mayAppear
        ? { userId, displayName: singleLine(row.displayName, GATEWAY_LIMITS.maxNameLength) }
        : null,
      text: mayAppear ? text : '',
    });
  }
  messages.sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId));
  return { messages, omitted, report };
}

/** bridgeUserId -> the external identity that account itself linked. */
function exportLinks(network: GatewayNetwork, links: unknown): Map<string, string> {
  // Validates shape and consent; the original spelling is what gets written.
  resolveIdentityLinks(network, links);
  const byUser = new Map<string, string>();
  for (const link of (links ?? []) as readonly IdentityLink[]) {
    if (byUser.has(link.bridgeUserId)) return refuse();
    byUser.set(link.bridgeUserId, link.externalId);
  }
  return byUser;
}

/**
 * Posting is open only when the permission manifest is present, complete and
 * shows no view/send restriction. Without that proof, only moderators may post.
 */
function eventsDefault(manifest: Manifest | null, channelId: string): 0 | 50 {
  if (!manifest || Object.values(manifest.unsupported).some(n => n > 0)) return 50;
  const channel = manifest.channels.find(c => c.channelSourceId === channelId);
  if (!channel) return 50;
  const restricted = PERMS.VIEW_CHANNELS | PERMS.SEND_MESSAGES;
  return channel.overrides.some(o => (o.deny & restricted) !== 0) ? 50 : 0;
}

export function exportToMatrixEvents(input: GatewayExportInput) {
  const { version, structure, manifest, now } = intake(input);
  const { messages, omitted, report } = collectHistory(structure, input.history, now);
  const linked = exportLinks('matrix', input.links);
  const sourceId = structure.community.sourceServerId;
  const exportedAt = Date.parse(structure.exportedAt);
  const system = `@bridge-export:${GATEWAY_PLACEHOLDER_DOMAIN}`;
  const roles = structure.roles.map(role => ({
    name: singleLine(role.name, GATEWAY_LIMITS.maxNameLength),
    suggested_power_level: matrixLevelForRolePermissions(role.permissions),
  }));
  const categories = new Map(structure.categories.map(c => [c.sourceId, c.name]));

  const rooms = structure.channels.filter(c => !omitted.has(c.sourceId)).map(channel => {
    const roomId = `!${shortHash(sourceId, channel.sourceId)}:${GATEWAY_PLACEHOLDER_DOMAIN}`;
    const state = (type: string, content: Record<string, unknown>) => ({
      type,
      state_key: '',
      event_id: `$${shortHash(sourceId, channel.sourceId, type)}`,
      room_id: roomId,
      sender: system,
      origin_server_ts: exportedAt,
      content,
    });
    const events: Array<Record<string, unknown>> = [
      state('m.room.create', {
        room_version: '10',
        'org.bridge.channel_type': channel.type,
        'org.bridge.category': singleLine(
          categories.get(channel.categorySourceId ?? '') ?? channel.legacyCategoryName,
          GATEWAY_LIMITS.maxNameLength),
        'org.bridge.nsfw': channel.nsfw,
      }),
      state('m.room.name', { name: singleLine(channel.name, GATEWAY_LIMITS.maxNameLength) }),
      state('m.room.topic', { topic: cleanText(channel.topic, 2048) }),
      state('m.room.join_rules', { join_rule: 'invite' }),
      state('m.room.history_visibility', { history_visibility: 'joined' }),
      state('m.room.power_levels', {
        // Member assignments are not part of the portable export, so nobody is elevated.
        users: {},
        users_default: 0,
        events_default: eventsDefault(manifest, channel.sourceId),
        state_default: 50,
        invite: 50,
        kick: 50,
        ban: 50,
        redact: 50,
        'org.bridge.roles': roles,
      }),
    ];
    for (const message of messages) {
      if (message.channelId !== channel.sourceId) continue;
      const author = message.author;
      events.push({
        type: 'm.room.message',
        event_id: `$${message.eventId}`,
        room_id: roomId,
        sender: author
          ? linked.get(author.userId) ?? `@bridge_${shortHash(sourceId, author.userId)}:${GATEWAY_PLACEHOLDER_DOMAIN}`
          : GATEWAY_REDACTED_MXID,
        origin_server_ts: message.at,
        content: author
          ? {
            msgtype: 'm.text',
            body: message.text,
            'org.bridge.display_name': author.displayName,
            'org.bridge.identity': linked.has(author.userId) ? 'linked' : 'external-placeholder',
          }
          : { msgtype: 'm.notice', body: '[redacted]', 'org.bridge.redacted': 'no-consent' },
      });
    }
    return { room_id: roomId, channelSourceId: channel.sourceId, events };
  });

  return {
    format: GATEWAY_MATRIX_FORMAT,
    version,
    exportedAt: structure.exportedAt,
    sourceServerId: sourceId,
    rooms,
    report,
  };
}

export function exportToIrcLog(input: GatewayExportInput) {
  const { version, structure, now } = intake(input);
  const { messages, omitted, report } = collectHistory(structure, input.history, now);
  const linked = exportLinks('irc', input.links);
  const sourceId = structure.community.sourceServerId;

  const nickFor = (author: NonNullable<ExportMessage['author']>): string => {
    const own = linked.get(author.userId);
    if (own) return own;
    const name = author.displayName.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
    // "ext|" marks a placeholder; the hash keeps equal names apart.
    return `ext|${name || 'user'}-${shortHash(sourceId, author.userId).slice(0, 6)}`;
  };

  const logs = structure.channels.filter(c => !omitted.has(c.sourceId)).map(channel => {
    const name = singleLine(channel.name, 50).replace(/[\s,:#]+/g, '-') || 'channel';
    const lines = [
      `# ${GATEWAY_IRC_FORMAT} v${version}`,
      `# channel: #${name}`,
      `# topic: ${singleLine(channel.topic, 400)}`,
    ];
    for (const message of messages) {
      if (message.channelId !== channel.sourceId) continue;
      const time = new Date(message.at).toISOString();
      lines.push(message.author
        ? `[${time}] <${nickFor(message.author)}> ${singleLine(message.text, GATEWAY_LIMITS.maxTextLength)}`.slice(0, GATEWAY_LIMITS.maxLineLength)
        : `[${time}] <${GATEWAY_REDACTED_NICK}> [redacted]`);
    }
    return { channelSourceId: channel.sourceId, channel: `#${name}`, log: `${lines.join('\n')}\n` };
  });

  return {
    format: GATEWAY_IRC_FORMAT,
    version,
    exportedAt: structure.exportedAt,
    sourceServerId: sourceId,
    logs,
    report,
  };
}

export { GatewayError };
