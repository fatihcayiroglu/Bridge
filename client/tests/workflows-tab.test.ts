// Settings > Workflows (D10-15): the panel is shown for the community open now, with only its text and announcement
// channels and the roles the server gives; without a community, or when the roles cannot be read, nothing breaks.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../js/core/api-fetch.js', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
const panel = vi.hoisted(() => vi.fn());
vi.mock('../js/core/automation/WorkflowsPanel.svelte', () => import('./fixtures/PropsProbe.svelte'));
(globalThis as { __propsProbe?: unknown }).__propsProbe = panel;

import WorkflowsTab from '../js/core/server-settings/tabs/WorkflowsTab.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

afterEach(() => { cleanup(); panel.mockClear(); apiFetch.mockReset(); BridgeRegistry.unregister('getCurrentServer'); BridgeRegistry.unregister('getCurrentServerChannels'); });

describe('Settings > Workflows', () => {
  it('shows the workflows of the community open now, with the channels a workflow may write in and its roles', async () => {
    BridgeRegistry.register('getCurrentServer', () => ({ _id: 's 1' }));
    BridgeRegistry.register('getCurrentServerChannels', () => [{ _id: 'c1', type: 'text' }, { _id: 'v1', type: 'voice' }, { _id: 'a1', type: 'announcement' }, { _id: 'n1' }]);
    apiFetch.mockResolvedValue({ ok: true, json: async () => [{ _id: 'r1', name: 'Mod' }] });
    render(WorkflowsTab);
    await waitFor(() => expect(panel.mock.calls.at(-1)?.[0]?.roles).toEqual([{ _id: 'r1', name: 'Mod' }]));
    const props = panel.mock.calls.at(-1)![0];
    expect(props.serverId).toBe('s 1');
    expect(props.channels.map((c: { _id: string }) => c._id)).toEqual(['c1', 'a1', 'n1']);
    expect(String(apiFetch.mock.calls[0]![0])).toContain('/api/servers/s%201/roles');
  });

  it('keeps no roles when they are refused or cannot be read, and a community known only by its id', async () => {
    BridgeRegistry.register('getCurrentServer', () => ({ id: 's2' }));
    BridgeRegistry.register('getCurrentServerChannels', () => null);
    apiFetch.mockResolvedValueOnce({ ok: false, json: async () => [] });
    render(WorkflowsTab);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
    expect(panel.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ serverId: 's2', channels: [], roles: [] }));
    cleanup();
    apiFetch.mockRejectedValueOnce(new Error('offline'));
    render(WorkflowsTab);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
    expect(panel.mock.calls.at(-1)![0].roles).toEqual([]);
  });

  it('shows nothing without a community', () => {
    BridgeRegistry.register('getCurrentServer', () => null);
    render(WorkflowsTab);
    expect(panel).not.toHaveBeenCalled();
  });
});
