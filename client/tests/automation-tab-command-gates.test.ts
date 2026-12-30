// A community may ask for a permission before a command of a bot is used, on top of what the bot asks for.
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, waitFor, fireEvent } from '@testing-library/svelte';
let permissions = 8;
let refuse = false;
let gates: Record<string, unknown>[] = [];
let apiMock: ReturnType<typeof vi.fn>;
vi.mock('../js/core/permissions/myPermissions.js', () => ({
  fetchMyPermissions: async () => permissions,
  hasPerm: (mask: number, flag: number) => (mask & flag) !== 0,
  PERM_MANAGE_ROLES: 4, PERM_MANAGE_SERVER: 8,
}));
vi.mock('../js/core/api-fetch.js', () => ({ apiFetch: (...args: unknown[]) => apiMock(...args) }));
vi.mock('../js/core/globals.js', () => ({ getAPI: () => '' }));
vi.mock('../js/core/bridge-registry.js', () => ({ BridgeRegistry: { call: () => [] } }));
vi.mock('../js/core/server-settings/stores/serverSettingsStore', () => ({
  getCurrentServerFromRegistry: () => ({ _id: 'server1' }), isStillCurrentServer: () => true,
}));
import AutomationTab from '../js/core/server-settings/tabs/AutomationTab.svelte';
const answer = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
const picker = (name: string) => [...document.querySelectorAll('select')].find(one => one.getAttribute('aria-label')?.startsWith(`${name}:`));
const written = () => apiMock.mock.calls.filter(call => call[1]?.method === 'PUT').map(call => JSON.parse(String(call[1].body)));
async function open() {
  render(AutomationTab);
  await waitFor(() => expect(document.querySelector('.state[aria-live]')).toBeNull());
}
beforeEach(() => {
  permissions = 8; refuse = false;
  gates = [
    { botId: 'b1', botName: 'Old bot', kind: 'slash', name: 'ban', asks: null, rule: null, suggested: 'BAN_MEMBERS' },
    { botId: 'b1', botName: 'Old bot', kind: 'context', name: 'Report', asks: 'KICK_MEMBERS', rule: 'MANAGE_ROLES', suggested: null },
  ];
  apiMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (!url.endsWith('/bot-commands')) return answer([]);
    if (options?.method !== 'PUT') return answer({ commands: gates });
    if (refuse) return answer({ error: 'No permission' }, 403);
    const { name, permission } = JSON.parse(String(options.body));
    gates = gates.map(one => one.name === name ? { ...one, rule: permission, suggested: null } : one);
    return answer({ ok: true, permission });
  });
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('the permissions a community asks for', () => {
  it('warns of an administrative command open to everybody, until it is closed', async () => {
    await open();
    expect(document.querySelectorAll('small.error')).toHaveLength(1);
    await fireEvent.change(picker('ban')!, { target: { value: 'BAN_MEMBERS' } });
    await waitFor(() => expect(document.querySelector('small.error')).toBeNull());
    expect(written()).toEqual([{ botId: 'b1', kind: 'slash', name: 'ban', permission: 'BAN_MEMBERS' }]);
    await waitFor(() => expect(picker('ban')?.value).toBe('BAN_MEMBERS'));
  });
  it('shows the one in force and takes it away', async () => {
    await open();
    expect(picker('Report')!.value).toBe('MANAGE_ROLES');
    await fireEvent.change(picker('Report')!, { target: { value: '' } });
    await waitFor(() => expect(written()).toEqual([{ botId: 'b1', kind: 'context', name: 'Report', permission: null }]));
  });
  it('goes back to what is in force when the server refuses', async () => {
    await open();
    refuse = true;
    await fireEvent.change(picker('Report')!, { target: { value: '' } });
    await waitFor(() => expect(document.querySelector('[role=alert]')).not.toBeNull());
    expect(picker('Report')!.value).toBe('MANAGE_ROLES');
  });
  it('is not asked for by somebody who does not manage the server', async () => {
    permissions = 4;
    await open();
    expect(picker('ban')).toBeUndefined();
    expect(apiMock.mock.calls.some(call => String(call[0]).endsWith('/bot-commands'))).toBe(false);
  });
});
