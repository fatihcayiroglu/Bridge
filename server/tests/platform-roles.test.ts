// The rules of who may give what to whom on the installation (lib/platformRoles.ts), without a database.
import {
  BUILT_IN_ROLES, CAPABILITIES, isCapability, may, refuseGrant, refuseOwnerChange, refuseRoleChange, type Authority, type Capability,
} from '../lib/platformRoles';

const who = (userId: string, capabilities: Capability[] = [], extra: Partial<Authority> = {}): Authority =>
  ({ userId, owner: false, capabilities: new Set(capabilities), roles: [], ...extra });
const owner = who('owner', [], { owner: true });
const manager = who('manager', ['roles.manage', 'users.read', 'network.ban'], { roles: ['managers'] });
const nobody = who('nobody');

describe('platform roles', () => {
  it('an owner may everything, a role only what is written in it', () => {
    for (const one of CAPABILITIES) expect(may(owner, one)).toBe(true);
    for (const one of CAPABILITIES) expect(may(who('a', [...BUILT_IN_ROLES.auditor]), one)).toBe((BUILT_IN_ROLES.auditor as readonly string[]).includes(one));
    expect(CAPABILITIES.some((one) => may(nobody, one))).toBe(false);
  });

  it('no role that comes with Bridge can hand out roles, and only reading is given to the auditor', () => {
    for (const role of Object.values(BUILT_IN_ROLES)) expect(role).not.toContain('roles.manage');
    for (const one of BUILT_IN_ROLES.auditor) expect(one).toMatch(/\.(read|verify)$/);
  });

  it('there is no capability to read what is encrypted or private', () => {
    expect(CAPABILITIES.filter((one) => /messag|dm|e2ee|decrypt|conversation/i.test(one))).toEqual([]);
    expect(isCapability('messages.read')).toBe(false);
  });

  it('nobody gives themselves anything, not even an owner or for something they have', () => {
    expect(refuseGrant(manager, manager, ['users.read'])).toBe('yourself');
    expect(refuseGrant(owner, owner, ['users.read'])).toBe('yourself');
  });

  it('nobody gives, or takes away, more than they have', () => {
    expect(refuseGrant(manager, nobody, ['users.read'])).toBeNull();
    expect(refuseGrant(manager, nobody, ['users.read', 'users.delete'])).toBe('more_than_you_have');
    expect(refuseGrant(who('x', ['users.read']), nobody, ['users.read'])).toBe('missing_capability');
    expect(refuseGrant(manager, who('t', ['audit.read']), ['users.read'])).toBe('target_has_more');
    expect(refuseGrant(manager, owner, ['users.read'])).toBe('target_has_more');
    expect(refuseGrant(owner, who('t', ['audit.read']), ['roles.manage'])).toBeNull();
  });

  it('a role somebody has themselves cannot be widened by them, nor one that gives more than they have', () => {
    expect(refuseRoleChange(manager, 'managers', ['users.read'], ['users.read', 'network.ban'])).toBe('yourself');
    expect(refuseRoleChange(manager, 'other', ['users.delete'], [])).toBe('more_than_you_have');
    expect(refuseRoleChange(manager, null, [], ['users.delete'])).toBe('more_than_you_have');
    expect(refuseRoleChange(manager, null, [], ['network.ban'])).toBeNull();
  });

  it('only an owner makes or ends an owner, not themselves, and never the last one', () => {
    const second = who('second', [], { owner: true });
    expect(refuseOwnerChange(manager, nobody, true, 2)).toBe('only_an_owner');
    expect(refuseOwnerChange(owner, owner, false, 2)).toBe('yourself');
    expect(refuseOwnerChange(owner, second, false, 1)).toBe('last_owner');
    expect(refuseOwnerChange(owner, second, false, 2)).toBeNull();
    expect(refuseOwnerChange(owner, nobody, true, 1)).toBeNull();
  });
});
