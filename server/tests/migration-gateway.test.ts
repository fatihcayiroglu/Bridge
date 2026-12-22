import { buildPortableCommunityStructure } from '../lib/portableCommunity';
import { buildPortableCommunityPermissionManifest } from '../lib/portableCommunityPermissions';
import { PERMS } from '../lib/permissions';
import { exportToIrcLog, exportToMatrixEvents, type GatewayHistory } from '../lib/migrationGatewayExport';
import { RAW_TEXT_FORMAT } from '../lib/storedText';
import {
  assertBoundedJson, GATEWAY_LIMITS, lowerTier, matrixLevelForRolePermissions,
  negotiateGatewayVersion, permissionsForTier, resolveIdentityLinks, singleLine,
  tierFromIrcPrefix, tierFromMatrixPowerLevel,
} from '../lib/migrationGatewayCommon';

const now = Date.parse('2026-11-28T00:00:00.000Z');
const at = new Date(now).toISOString();
const room = { _id: 'room', name: 'general', type: 'text', topic: 'a\r\nsecond line', serverId: 'community', categoryId: 'cat' };
const ephemeral = { ...room, _id: 'ephemeral', name: 'Temporary' };
const role = { _id: 'role', name: 'Medic', permissions: PERMS.ADMINISTRATOR, serverId: 'community' };
const community = { _id: 'community', name: 'Community' };
const structure = buildPortableCommunityStructure(community, [{ _id: 'cat', name: 'Support' }], [room, ephemeral], [role], at);
const permissionFile = (deny: number, partial = false, unsupported = false) => buildPortableCommunityPermissionManifest(
  community, partial ? [room] : [room, ephemeral], [role], [
    { channelId: 'room', canonical: [{ channelId: 'room', roleId: 'role', allow: 0, deny }], legacy: unsupported ? [{}] : [] },
    ...(partial ? [] : [{ channelId: 'ephemeral', canonical: [], legacy: [] }]),
  ], at,
);

describe('offline migration gateway input and mappings', () => {
  it('selects the highest supported version and refuses malformed negotiation', () => {
    expect(negotiateGatewayVersion(1)).toBe(1);
    expect(negotiateGatewayVersion([133, 1, 9])).toBe(1);
    for (const bad of [[2], 0, Infinity, '1', [], Array(17).fill(1)]) {
      expect(() => negotiateGatewayVersion(bad)).toThrow('GATEWAY_UNSUPPORTED_VERSION');
    }
  });

  it('checks bounded JSON before consuming it and removes text controls', () => {
    expect(() => assertBoundedJson({ value: [1, null, false, 'safe'] })).not.toThrow();
    expect(() => assertBoundedJson(JSON.parse('{"__proto__":{"x":1}}'))).toThrow('GATEWAY_INVALID_INPUT');
    expect(() => assertBoundedJson(new Map())).toThrow('GATEWAY_INVALID_INPUT');
    expect(() => assertBoundedJson(Infinity)).toThrow('GATEWAY_INVALID_INPUT');
    expect(() => assertBoundedJson({ tooLong: 'x'.repeat(GATEWAY_LIMITS.maxBytes) })).toThrow('GATEWAY_LIMIT_EXCEEDED');
    expect(() => assertBoundedJson([[[[[[[[[[[[[[[[[[null]]]]]]]]]]]]]]]]]])).toThrow('GATEWAY_LIMIT_EXCEEDED');
    expect(singleLine(' a\u0000\u202e\t\r\n\u2029b ', 40)).toBe('a b');
  });

  it('keeps identities opt-in and constrains roles to understood permissions', () => {
    const link = { externalId: 'Ada', bridgeUserId: 'u', consentedByUserId: 'u' };
    expect(resolveIdentityLinks('irc', [link]).get('ada')).toBe('u');
    expect(() => resolveIdentityLinks('irc', [link, { ...link, externalId: 'ADA' }])).toThrow('GATEWAY_INVALID_INPUT');
    expect(() => resolveIdentityLinks('irc', [{ ...link, consentedByUserId: 'other' }])).toThrow('GATEWAY_INVALID_INPUT');
    expect(() => resolveIdentityLinks('matrix', [link])).toThrow('GATEWAY_INVALID_INPUT');
    expect(resolveIdentityLinks('matrix', [{ ...link, externalId: '@ada:example.test' }]).get('@ada:example.test')).toBe('u');
    expect([100, 50, 0, 99].map(tierFromMatrixPowerLevel)).toEqual(['admin', 'moderator', 'member', 'none']);
    expect(['@', '+', '~', ''].map(tierFromIrcPrefix)).toEqual(['moderator', 'member', 'none', 'member']);
    expect(lowerTier('admin', 'member')).toBe('member');
    expect(lowerTier('none', 'moderator')).toBe('none');
    expect(permissionsForTier('admin') & PERMS.ADMINISTRATOR).toBe(0);
    expect(matrixLevelForRolePermissions(-1)).toBe(0);
    expect(matrixLevelForRolePermissions(PERMS.ADMINISTRATOR)).toBe(100);
    expect(matrixLevelForRolePermissions(PERMS.KICK_MEMBERS | PERMS.BAN_MEMBERS | PERMS.MANAGE_MESSAGES)).toBe(50);
    expect(matrixLevelForRolePermissions(PERMS.KICK_MEMBERS)).toBe(0);
  });
});

describe('offline metadata conversion and evidence boundaries', () => {
  it('exports invite-only Matrix room metadata and treats incomplete authority conservatively', () => {
    const byPower = (permissions?: unknown) => exportToMatrixEvents({ structure, permissions, formatVersion: [1] })
      .rooms[1]!.events.find(event => event.type === 'm.room.power_levels')?.content;
    expect(byPower()).toMatchObject({ events_default: 50, users: {} });
    expect(byPower(permissionFile(0))).toMatchObject({ events_default: 0, users: {} });
    expect(byPower(permissionFile(PERMS.SEND_MESSAGES))).toMatchObject({ events_default: 50 });
    expect(byPower(permissionFile(0, false, true))).toMatchObject({ events_default: 50 });
    expect(() => byPower(permissionFile(0, true))).toThrow('GATEWAY_INVALID_INPUT');
    expect(() => exportToMatrixEvents({ structure: { ...structure, version: 2 }, formatVersion: 1 })).toThrow('GATEWAY_INVALID_INPUT');

    const bundle = exportToMatrixEvents({ structure, formatVersion: 1 });
    expect(bundle.rooms).toHaveLength(2);
    expect(JSON.stringify(bundle)).toContain('bridge.invalid');
    expect(bundle.rooms[1]!.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'm.room.join_rules', content: { join_rule: 'invite' } }),
      expect.objectContaining({ type: 'm.room.history_visibility', content: { history_visibility: 'joined' } }),
      expect.objectContaining({ type: 'm.room.create', content: expect.objectContaining({ 'org.bridge.category': 'Support' }) }),
    ]));
    expect(bundle.report.messages).toBe(0);
    expect(exportToIrcLog({ structure, formatVersion: 1 }).logs[1]?.log).toBe('# bridge-gateway-irc-log v1\n# channel: #general\n# topic: a second line\n');
  });

  it('excludes encrypted, expired, hidden and unknown records and never copies unconsented text', () => {
    const message = { _id: 'visible', channelId: 'room', userId: 'consented', displayName: 'Ada', createdAt: now, content: 'hello <@123>' };
    const withMessage = (id: string, fields: Record<string, unknown>) => ({ ...message, _id: id, ...fields });
    const history = {
      channels: [{ channelId: 'room', e2ee: false, expiresAt: null }, { channelId: 'ephemeral', e2ee: false, expiresAt: now + 1 }],
      consentedAuthorIds: ['consented'],
      messages: [message, withMessage('unconsented', { userId: 'other', content: 'private-unconsented' }),
        withMessage('deleted', { deletedAt: now, content: 'private-deleted' }),
        withMessage('hidden', { moderationState: 'held', content: 'private-hidden' }),
        withMessage('encrypted', { type: 'e2ee', content: 'private-encrypted' }),
        withMessage('expired', { channelId: 'ephemeral', content: 'private-ephemeral' }),
        withMessage('unknown', { channelId: 'other', content: 'private-unknown' }),
        withMessage('bad-time', { createdAt: 'invalid' }), withMessage('unsupported', { type: 'file' }), message],
    };
    const converted = exportToIrcLog({ structure, history, formatVersion: 1, now,
      links: [{ externalId: 'Ada', bridgeUserId: 'consented', consentedByUserId: 'consented' }] });
    expect(converted.logs).toHaveLength(1);
    expect(converted.logs[0]?.log).toContain('<Ada> hello @[mention]');
    expect(converted.logs[0]?.log).toContain('<redacted> [redacted]');
    expect(JSON.stringify(converted)).not.toMatch(/private-|<@123>/);
    expect(converted.report).toEqual({ messages: 1, redactedNoConsent: 1, omittedChannels: 1,
      excluded: { deleted: 1, hidden: 1, expired: 1, encrypted: 1, unsupported: 3, unknownChannel: 1 } });
    const matrix = exportToMatrixEvents({ structure, history, formatVersion: 1, now });
    expect(JSON.stringify(matrix)).toContain('external-placeholder');
    expect(JSON.stringify(matrix)).toContain('no-consent');
    expect(JSON.stringify(matrix)).not.toContain('private-');
  });

  it.each([false, true])('honors restrictive channel metadata in either order (reverse=%s)', reverse => {
    const channels = [
      { channelId: 'room', e2ee: true, expiresAt: null },
      { channelId: 'room', e2ee: false, expiresAt: null },
      { channelId: 'ephemeral', e2ee: true, expiresAt: null },
      { channelId: 'ephemeral', e2ee: false, expiresAt: now + 1 },
      { channelId: 'ephemeral', e2ee: false, expiresAt: null },
    ];
    const history = {
      channels: reverse ? channels.reverse() : channels,
      consentedAuthorIds: ['consented'],
      messages: ['room', 'ephemeral'].map(channelId => ({
        _id: channelId, channelId, userId: 'consented', createdAt: now, content: 'restricted-message',
      })),
    };
    const input = { structure, history, formatVersion: 1, now };
    const matrix = exportToMatrixEvents(input);
    const irc = exportToIrcLog(input);

    expect(matrix.rooms.map(room => room.channelSourceId)).toEqual(['room']);
    expect(irc.logs.map(log => log.channelSourceId)).toEqual(['room']);
    for (const bundle of [matrix, irc]) {
      expect(JSON.stringify(bundle)).not.toContain('restricted-message');
      expect(bundle.report).toMatchObject({
        messages: 0, omittedChannels: 1, excluded: { encrypted: 1, expired: 1 },
      });
    }
  });

  it('rejects a portable structure that exceeds the migration room limit', () => {
    const channels = Array.from({ length: GATEWAY_LIMITS.maxRooms + 1 }, (_, i) => ({
      ...room, _id: `room-${i}`, categoryId: null,
    }));
    const oversized = buildPortableCommunityStructure(community, [], channels, [role], at);
    expect(oversized.channels).toHaveLength(GATEWAY_LIMITS.maxRooms + 1);
    expect(() => exportToMatrixEvents({ structure: oversized, formatVersion: 1, now }))
      .toThrow('GATEWAY_LIMIT_EXCEEDED');
  });

  it.each([-1, 0.5])('refuses clock input %s before exporting channel history', clock => {
    expect(() => exportToIrcLog({ structure, formatVersion: 1, now: clock }))
      .toThrow('GATEWAY_INVALID_INPUT');
  });

  it('bounds history size and rejects malformed history collections', () => {
    const emptyHistory = { channels: [], consentedAuthorIds: [], messages: [] };
    const invalid = [
      { ...emptyHistory, messages: new Array(GATEWAY_LIMITS.maxEvents + 1).fill({}) },
      { ...emptyHistory, messages: 'bad' },
      { ...emptyHistory, channels: null },
      { ...emptyHistory, consentedAuthorIds: {} },
    ];
    for (const history of invalid) {
      expect(() => exportToMatrixEvents({ structure, formatVersion: 1, now, history: history as GatewayHistory }))
        .toThrow('GATEWAY_LIMIT_EXCEEDED');
    }
  });

  it('retains text encoding and isolates each room while withholding unidentified authors', () => {
    const oldCategoryRoom = { ...ephemeral, categoryId: null, category: 'Legacy section' };
    const rooms = buildPortableCommunityStructure(
      community, [{ _id: 'cat', name: 'Support' }], [room, oldCategoryRoom], [role], at,
    );
    const message = { channelId: 'room', userId: 'consented', displayName: '夜', createdAt: String(now) };
    const history = {
      channels: [{ channelId: 'room', expiresAt: null, e2ee: false },
        { channelId: 'ephemeral', expiresAt: null, e2ee: false }],
      consentedAuthorIds: ['consented'],
      messages: [
        { ...message, _id: 'literal', type: null, contentFormat: RAW_TEXT_FORMAT, content: 'raw &lt;tag&gt;' },
        { ...message, _id: 'legacy', channelId: 'ephemeral', content: 'legacy &lt;tag&gt;' },
        { ...message, _id: 'anonymous', userId: 99, displayName: 'private-name', content: 'private-text' },
        { ...message, _id: 'invalid-room', channelId: 99, content: 'private-room' },
        { ...message, _id: 99, content: 'private-message-id' },
        { ...message, _id: 'invalid-raw', contentFormat: RAW_TEXT_FORMAT, content: { unsafe: 'private-body' } },
        { ...message, _id: 'invalid-type', type: 99, content: 'private-type' },
        { ...message, _id: 'invalid-time', createdAt: '8640000000000001', content: 'private-time' },
      ],
    };
    const author = { bridgeUserId: 'consented', consentedByUserId: 'consented' };
    const input = { structure: rooms, history, formatVersion: 1, now };
    const matrix = exportToMatrixEvents({ ...input, links: [{ ...author, externalId: '@ada:example.test' }] });
    const general = matrix.rooms.find(chan => chan.channelSourceId === 'room');
    const other = matrix.rooms.find(chan => chan.channelSourceId === 'ephemeral');
    expect(general?.events.filter(event => event.type === 'm.room.message')).toEqual(expect.arrayContaining([
      expect.objectContaining({ sender: '@ada:example.test', content: expect.objectContaining({
        body: 'raw &lt;tag&gt;', 'org.bridge.identity': 'linked',
      }) }),
      expect.objectContaining({ sender: '@redacted:bridge.invalid', content: expect.objectContaining({ body: '[redacted]' }) }),
    ]));
    expect(other?.events.filter(event => event.type === 'm.room.message')).toEqual([
      expect.objectContaining({ content: expect.objectContaining({ body: 'legacy <tag>' }) }),
    ]);
    expect(other?.events.find(event => event.type === 'm.room.create')?.content)
      .toMatchObject({ 'org.bridge.category': 'Legacy section' });

    const irc = exportToIrcLog(input);
    expect(irc.logs.find(log => log.channelSourceId === 'room')?.log).toMatch(/<ext\|user-[a-f0-9]{6}> raw &lt;tag&gt;/);
    expect(irc.logs.find(log => log.channelSourceId === 'room')?.log).not.toContain('legacy');
    expect(irc.logs.find(log => log.channelSourceId === 'ephemeral')?.log).toContain('legacy <tag>');
    expect(JSON.stringify({ matrix, irc })).not.toContain('private-');
    expect(matrix.report).toMatchObject({
      messages: 2, redactedNoConsent: 1, excluded: { unknownChannel: 1, unsupported: 4 },
    });
    expect(irc.report).toEqual(matrix.report);
  });

  it('omits invalid channel lifetimes and excludes encrypted channel and message content', () => {
    const message = { channelId: 'room', userId: 'u', createdAt: now, content: 'private' };
    const history: GatewayHistory = {
      channels: [{ channelId: 'room', expiresAt: null, e2ee: true },
        { channelId: 'ephemeral', expiresAt: 'corrupt', e2ee: false }],
      consentedAuthorIds: ['u'],
      messages: [{ ...message, _id: 'encrypted' }, { ...message, _id: 'expired', channelId: 'ephemeral' }],
    };
    const matrix = exportToMatrixEvents({ structure, history, formatVersion: 1, now });
    expect(matrix.rooms.map(chan => chan.channelSourceId)).toEqual(['room']);
    expect(matrix.rooms[0]?.events.some(event => event.type === 'm.room.message')).toBe(false);
    expect(matrix.report).toMatchObject({ messages: 0, omittedChannels: 1, excluded: { encrypted: 1, expired: 1 } });
  });

  it('refuses multiple external identities for one opted-in author', () => {
    const author = { bridgeUserId: 'u', consentedByUserId: 'u' };
    expect(() => exportToIrcLog({
      structure, now, formatVersion: 1,
      links: [{ ...author, externalId: 'Ada' }, { ...author, externalId: 'AdaTwo' }],
    })).toThrow('GATEWAY_INVALID_INPUT');
  });
});
