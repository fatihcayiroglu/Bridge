<script lang="ts">
  // Settings > Workflows (D10-15): the community's workflows, with the channels and roles they may name.
  import { onMount } from 'svelte';
  import { apiFetch } from '../../api-fetch.js';
  import { getAPI } from '../../globals.js';
  import { BridgeRegistry } from '../../bridge-registry.js';
  import WorkflowsPanel from '../../automation/WorkflowsPanel.svelte';
  import { getCurrentServerFromRegistry } from '../stores/serverSettingsStore';

  interface Row { _id: string; name?: string; type?: string }
  const server = getCurrentServerFromRegistry();
  const serverId = String(server?._id ?? server?.id ?? '');
  let roles = $state<Row[]>([]);
  const all = BridgeRegistry.call<Row[]>('getCurrentServerChannels');
  const channels = (Array.isArray(all) ? all : []).filter((r) => ['text', 'announcement'].includes(String(r.type ?? 'text')));

  onMount(() => {
    void (async () => {
      try {
        const res = await apiFetch(`${getAPI()}/api/servers/${encodeURIComponent(serverId)}/roles`);
        if (res.ok) roles = await res.json() as Row[];
      } catch { roles = []; }
    })();
  });
</script>

{#if serverId}<WorkflowsPanel {serverId} {channels} {roles} />{/if}
