// server/tests/reaction-role-settle.test.ts — what a click on a reaction role leads to (lib/reactionRoles.ts).
process.env.NODE_ENV = 'test';
jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());

import { openToAll, parseRule, settle, shutsOut, type Rule } from '../lib/reactionRoles';
import { DEFAULT_PERMISSIONS, PERMS } from '../lib/permissions';

const ME = 'me';
const rules: Rule[] = [
  { emoji: '🎮', roleId: 'games' }, { emoji: '🎮', roleId: 'news' }, { emoji: '📰', roleId: 'news' },
  { emoji: '❤️', roleId: 'red', exclusive: true }, { emoji: '💙', roleId: 'blue', exclusive: true }, { emoji: '💚', roleId: 'green', exclusive: true },
];

describe('settle', () => {
  it('one reaction may give several roles, and gives nothing twice', () => {
    expect(settle(rules, { '🎮': [ME] }, '🎮', ME, [])).toEqual({ add: ['games', 'news'], remove: [], drop: [] });
    expect(settle(rules, { '🎮': [ME] }, '🎮', ME, ['news', 'games'])).toEqual({ add: [], remove: [], drop: [] });
  });

  it('taking the reaction back keeps a role that another reaction still gives', () => {
    expect(settle(rules, { '📰': [ME] }, '🎮', ME, ['games', 'news', 'x'])).toEqual({ add: [], remove: ['games'], drop: [] });
  });

  it('an exclusive choice replaces the other one with its reaction, and leaves everything else', () => {
    expect(settle(rules, { '💙': [ME, 'other'], '❤': [ME], '🎮': [ME] }, '❤', ME, ['blue', 'games']))
      .toEqual({ add: ['red'], remove: ['blue'], drop: ['💙'] });
  });

  it('❤ and ❤️ are the same reaction, whichever the keyboard sends', () => {
    expect(settle(rules, { '❤': [ME] }, '❤', ME, []).add).toEqual(['red']);
    expect(settle([{ emoji: '❤', roleId: 'red' }], { '❤️': [] }, '❤️', ME, ['red']).remove).toEqual(['red']);
  });

  it('a reaction without a rule, and somebody else’s, change nothing', () => {
    expect(settle(rules, { '👍': [ME] }, '👍', ME, ['games'])).toEqual({ add: [], remove: [], drop: [] });
    expect(settle(rules, { '🎮': ['other'] }, '🎮', ME, []).add).toEqual([]);
  });
});

it('only roles without rights over others are open to all', () => {
  const harmless = PERMS.VIEW_CHANNELS | PERMS.SEND_MESSAGES | PERMS.EMBED_LINKS | PERMS.ATTACH_FILES | PERMS.ADD_REACTIONS
    | PERMS.USE_SLASH | PERMS.READ_HISTORY | PERMS.CONNECT | PERMS.SPEAK | PERMS.USE_BOT_COMMANDS;
  expect(openToAll({ permissions: harmless })).toBe(true);
  expect(openToAll({ permissions: String(harmless) })).toBe(true);
  for (const [name, bit] of Object.entries(PERMS)) expect([name, openToAll({ permissions: harmless | bit })]).toEqual([name, (harmless & bit) !== 0]);
  for (const role of [null, undefined, {}, { permissions: 'x' }, { permissions: -1 }]) expect(openToAll(role)).toBe(false);
});

it('parseRule takes only complete rules', () => {
  const good = { channelId: 'c', messageId: 'm', emoji: ' 👨‍👩‍👧‍👦 ', roleId: 'r' };
  expect(parseRule(good)).toEqual({ ...good, emoji: '👨‍👩‍👧‍👦', exclusive: false });
  for (const bad of [null, 'x', [], { ...good, roleId: '' }, { ...good, emoji: 5 }, { ...good, emoji: 'x'.repeat(33) }, { ...good, exclusive: 'yes' }, { ...good, messageId: { $ne: 1 } }]) {
    expect(parseRule(bad)).toBeNull();
  }
});

it('a first role without rights would shut its owner out', () => {
  const rights = new Map([['bare', 0], ['member', DEFAULT_PERMISSIONS]]);
  const give = (id: string, remove: string[] = []) => ({ add: [id], remove, drop: [] });
  expect(shutsOut(rights, [], give('bare'))).toBe(true);
  expect(shutsOut(rights, [], give('member'))).toBe(false);
  expect(shutsOut(rights, ['member'], give('bare'))).toBe(false);
  expect(shutsOut(rights, ['member'], give('bare', ['member']))).toBe(true);
  expect(shutsOut(rights, ['bare'], give('bare'))).toBe(false); // nothing left to lose
});
