// The parts of the web app a phone's link is carried out through (client/js/core/native-deeplink.ts): each one asks the
// screen that owns the place, and a direct message or a group opens only when its screen is there and the group is the
// person's own. The routing itself is tested in p4-native-deeplink.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../js/core/auth-compat.ts', () => ({ readToken: vi.fn(() => 'token') }));
vi.mock('../js/core/session-authority.ts', () => ({ isLocalOnlySession: vi.fn(() => false), setSessionAuthority: vi.fn() }));
const apiFetch = vi.hoisted(() => vi.fn(async () => new Response('{}')));
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch }));

import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { nativeDeepLinkRegistryDeps as deps } from '../js/core/native-deeplink.ts';
import { readToken } from '../js/core/auth-compat.ts';
import { isLocalOnlySession } from '../js/core/session-authority.ts';

const NAMES = ['selectServer', 'navigateToChannel', 'getAvailableServers', 'loadServers', 'toast', 'getMe', 'openDm',
  'groupDmPanel:openGroupDm', 'groupDmPanel:getGroups', 'groupDmPanel:loadList'];

beforeEach(() => { apiFetch.mockClear(); vi.mocked(readToken).mockReturnValue('token'); vi.mocked(isLocalOnlySession).mockReturnValue(false); });
afterEach(() => { for (const n of NAMES) BridgeRegistry.unregister(n); vi.useRealTimers(); });

describe('the screens a link goes through', () => {
  it('is ready only once the community list and channels can be reached, and asks each for its part', async () => {
    expect(deps.ready()).toBe(false);
    const select = vi.fn();
    const nav = vi.fn(() => true);
    const load = vi.fn();
    const toast = vi.fn();
    BridgeRegistry.register('selectServer', select);
    BridgeRegistry.register('navigateToChannel', nav);
    BridgeRegistry.register('getAvailableServers', () => [{ _id: 's1' }]);
    BridgeRegistry.register('loadServers', load);
    BridgeRegistry.register('toast', toast);
    expect(deps.ready()).toBe(true);
    expect(deps.servers()).toEqual([{ _id: 's1' }]);
    deps.selectServer({ _id: 's1' } as never);
    expect(select).toHaveBeenCalledWith({ _id: 's1' });
    deps.loadServers();
    expect(load).toHaveBeenCalled();
    expect(deps.navigateToChannel('c1', 'm1', { _id: 's1' } as never)).toBe(true);
    expect(nav).toHaveBeenCalledWith('c1', 'm1', { _id: 's1' });
    deps.toast('hi', 'info');
    expect(toast).toHaveBeenCalledWith('hi', 'info');
    await deps.post('/api/x');
    await deps.get('/api/y');
    expect(apiFetch).toHaveBeenNthCalledWith(1, '/api/x', expect.objectContaining({ method: 'POST', body: '{}' }));
    expect(apiFetch).toHaveBeenNthCalledWith(2, '/api/y');
  });

  it('with no communities or no answer, there is nothing to go to', () => {
    BridgeRegistry.register('getAvailableServers', () => undefined);
    BridgeRegistry.register('navigateToChannel', () => undefined);
    expect(deps.servers()).toEqual([]);
    expect(deps.navigateToChannel('c1', null, null as never)).toBe(false);
  });

  it('counts as signed in only with a token, a person, and not on a device-only session', () => {
    BridgeRegistry.register('getMe', () => ({ _id: 'u1' }));
    expect(deps.signedIn()).toBe(true);
    expect(deps.sessionOwner()).toBe('u1');
    vi.mocked(isLocalOnlySession).mockReturnValue(true);
    expect(deps.signedIn()).toBe(false);
    vi.mocked(isLocalOnlySession).mockReturnValue(false);
    vi.mocked(readToken).mockReturnValue(null as never);
    expect(deps.signedIn()).toBe(false);
    vi.mocked(readToken).mockReturnValue('token');
    BridgeRegistry.register('getMe', () => null);
    expect(deps.signedIn()).toBe(false);
  });

  it('a direct message opens through its screen, once that screen is there', async () => {
    vi.useFakeTimers();
    const gone = deps.openDm('u2');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await gone).toBe(false);
    vi.useRealTimers();
    BridgeRegistry.register('openDm', vi.fn(async () => true));
    expect(await deps.openDm('u2')).toBe(true);
    BridgeRegistry.register('openDm', vi.fn(() => undefined));
    expect(await deps.openDm('u2')).toBe(false);
  });

  it('a group opens only when it is one of the person\'s own, read after the list is loaded again', async () => {
    vi.useFakeTimers();
    const gone = deps.openGroupDm('g1');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await gone).toBe(false);
    vi.useRealTimers();
    const openGroup = vi.fn(async () => true);
    const loadList = vi.fn(async () => undefined);
    BridgeRegistry.register('groupDmPanel:openGroupDm', openGroup);
    BridgeRegistry.register('groupDmPanel:loadList', loadList);
    BridgeRegistry.register('groupDmPanel:getGroups', () => [{ _id: 'g0' }, null, { _id: 'g1' }]);
    expect(await deps.openGroupDm('g1')).toBe(true);
    expect(loadList).toHaveBeenCalled();
    expect(openGroup).toHaveBeenCalledWith({ _id: 'g1' });
    expect(await deps.openGroupDm('g9')).toBe(false);
    BridgeRegistry.register('groupDmPanel:getGroups', () => undefined);
    expect(await deps.openGroupDm('g1')).toBe(false);
    BridgeRegistry.register('groupDmPanel:getGroups', () => [{ _id: 'g1' }]);
    BridgeRegistry.register('groupDmPanel:openGroupDm', () => undefined);
    expect(await deps.openGroupDm('g1')).toBe(false);
  });
});
