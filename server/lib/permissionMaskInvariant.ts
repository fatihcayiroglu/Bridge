/**
 * Canonical persisted/request permission-mask validation.
 *
 * Bridge deliberately uses only bits <= 30 because JavaScript bitwise
 * operators are signed 32-bit. Keep this constant in sync with PERMS below.
 * Tests assert the relationship so schema/repository/runtime
 * cannot drift independently.
 */
export const VALID_PERMISSION_BITS = 0x413fffff; // bits 0..21, 24 and 30

export const PERMS = {
  VIEW_CHANNELS:     1 << 0,
  MANAGE_CHANNELS:   1 << 1,
  MANAGE_ROLES:      1 << 2,
  MANAGE_SERVER:     1 << 3,
  KICK_MEMBERS:      1 << 4,
  BAN_MEMBERS:       1 << 5,
  MANAGE_NICKNAMES:  1 << 6,
  MANAGE_MEMBERS:    1 << 6,
  TIMEOUT_MEMBERS:   1 << 7,
  SEND_MESSAGES:     1 << 8,
  MANAGE_MESSAGES:   1 << 9,
  EMBED_LINKS:       1 << 10,
  ATTACH_FILES:      1 << 11,
  ADD_REACTIONS:     1 << 12,
  USE_SLASH:         1 << 13,
  MENTION_EVERYONE:  1 << 14,
  READ_HISTORY:      1 << 15,
  CONNECT:           1 << 16,
  SPEAK:             1 << 17,
  MUTE_MEMBERS:      1 << 18,
  DEAFEN_MEMBERS:    1 << 19,
  MOVE_MEMBERS:      1 << 20,
  USE_BOT_COMMANDS:  1 << 21,
  ADMINISTRATOR:     1 << 30,
  ADMIN:             1 << 30,
  MANAGE_WEBHOOKS:   1 << 24,
} as const;

export function parsePermissionMask(value: unknown, label = 'permission mask'): number {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    parsed = Number(value);
  } else {
    throw new TypeError(`Invalid ${label}`);
  }

  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > VALID_PERMISSION_BITS) {
    throw new TypeError(`Invalid ${label}`);
  }
  if ((parsed & ~VALID_PERMISSION_BITS) !== 0) {
    throw new TypeError(`Invalid ${label}`);
  }
  return parsed;
}

export function parsePermissionPair(
  allowValue: unknown,
  denyValue: unknown,
  label = 'permission override',
): { allow: number; deny: number } {
  const allow = parsePermissionMask(allowValue, `${label} allow`);
  const deny = parsePermissionMask(denyValue, `${label} deny`);
  if ((allow & deny) !== 0) throw new TypeError(`Invalid ${label}: allow/deny overlap`);
  return { allow, deny };
}
