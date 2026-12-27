<!-- client/js/core/settings/AppealsControl.svelte -->
<!--
  Appeals against bans, timeouts and kicks (server/routes/appeals.ts).
  Without a server: what was decided about this account, with the appeal against it, and for operators what owners
  decided. With one: the appeals waiting there. The server decides who may see and end what; whoever may not gets
  nothing here. Loaded lazily from the Privacy tab and from the moderation tab of a server.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t, localeTag } from '../i18n/reactive.svelte.ts';
  import { apiFetch } from '../api-fetch.js';
  import { getAPI } from '../globals.js';

  interface Appeal { id: string; state: string; statement: string; reasonCode: string | null; answer: string | null }
  interface Decision {
    id: string; serverId: string; serverName: string; action: string; reason: string; at: number; until: number; appeal: Appeal | null;
  }
  interface OpenAppeal {
    id: string; serverId: string; serverName: string; action: string; reason: string; statement: string; appellantName: string | null; decidedAt: number;
  }

  let { serverId = null }: { serverId?: string | null } = $props();

  let phase = $state<'loading' | 'ready' | 'error'>('loading');
  let mine = $state<Decision[]>([]);
  let open = $state<OpenAppeal[]>([]);
  let forOthers = $state(0);
  let writing = $state<string | null>(null);
  let text = $state('');
  let busy = $state(false);
  let notice = $state('');
  let refusal = $state('');

  const ACTIONS = $derived<Record<string, string>>({ ban: t('appeal_action_ban'), timeout: t('appeal_action_timeout'), kick: t('appeal_action_kick') });
  const STATES = $derived<Record<string, string>>({
    submitted: t('appeal_waiting'), upheld: t('appeal_upheld'), overturned: t('appeal_overturned'), withdrawn: t('appeal_withdrawn'),
  });
  const REASONS = $derived<Record<string, string>>({
    mistaken: t('appeal_mistaken'), disproportionate: t('appeal_too_harsh'), new_information: t('appeal_new_information'),
  });
  const REFUSALS = $derived<Record<string, string>>({
    APPEAL_WINDOW_CLOSED: t('appeal_too_late'), ALREADY_APPEALED: t('appeal_already'), APPEAL_ENDED: t('appeal_gone'), APPEAL_NOT_FOUND: t('appeal_gone'),
    DECISION_NOT_FOUND: t('appeal_gone'), NOT_THIS_REVIEWER: t('appeal_not_yours'), MISSING_PERMISSION: t('appeal_not_yours'),
  });
  const what = (action: string): string => ACTIONS[action] ?? action;
  const when = (ms: number): string => new Date(ms).toLocaleString(localeTag());
  const url = (path: string): string => `${getAPI()}/api${path}`;

  async function read<T>(path: string): Promise<T | null> {
    const res = await apiFetch(url(path), { cache: 'no-store' });
    // Not for this person, or a server that has no appeals yet.
    if (res.status === 403 || res.status === 404) return null;
    if (!res.ok) throw new Error(String(res.status));
    return await res.json() as T;
  }

  async function load(): Promise<void> {
    try {
      if (serverId) {
        const got = await read<{ appeals: OpenAppeal[]; forOthers: number }>(`/servers/${encodeURIComponent(serverId)}/appeals`);
        open = got?.appeals ?? [];
        forOthers = got?.forOthers ?? 0;
      } else {
        const [own, owners] = await Promise.all([
          read<{ decisions: Decision[] }>('/appeals'), read<{ appeals: OpenAppeal[] }>('/appeals/against-owners'),
        ]);
        mine = own?.decisions ?? [];
        open = owners?.appeals ?? [];
      }
      phase = 'ready';
    } catch { phase = 'error'; }
  }
  onMount(() => { void load(); });

  function write(id: string | null): void { writing = id; text = ''; refusal = ''; }

  async function send(path: string, body: Record<string, unknown>, done: string): Promise<void> {
    if (busy) return;
    busy = true; refusal = ''; notice = '';
    try {
      const res = await apiFetch(url(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (res.ok) {
        write(null);
        notice = done;
      } else {
        const { code } = await res.json().catch(() => ({})) as { code?: string };
        refusal = REFUSALS[code ?? ''] ?? t('appeal_failed');
      }
      await load();
    } catch { refusal = t('appeal_failed'); }
    finally { busy = false; }
  }

  const appeal = (decisionId: string) => {
    if (!text.trim()) { refusal = t('appeal_text_needed'); return; }
    void send('/appeals', { decisionId, statement: text.trim() }, t('appeal_sent'));
  };
  const withdraw = (id: string) => void send(`/appeals/${encodeURIComponent(id)}/withdraw`, {}, t('appeal_withdrawn'));
  const decide = (one: OpenAppeal, reasonCode: string) => void send(
    `/servers/${encodeURIComponent(one.serverId)}/appeals/${encodeURIComponent(one.id)}/decision`,
    { outcome: reasonCode === 'decision_correct' ? 'upheld' : 'overturned', reasonCode, answer: text.trim() }, t('appeal_done'),
  );
</script>

{#if phase === 'loading'}
  <p class="appeal-note">{t('appeal_loading')}</p>
{:else if phase === 'error'}
  <p class="field-error" role="alert">{t('appeal_load_failed')}</p>
{:else}
  <div data-testid="appeals-control">
    {#if notice}<p role="status">{notice}</p>{/if}
    {#if refusal}<p class="field-error" role="alert">{refusal}</p>{/if}

    {#if serverId || open.length}
      <h3 class="field-label">{t('appeals_waiting')}</h3>
      {#if forOthers}<p class="appeal-note">{t('appeals_for_others', undefined, { count: forOthers })}</p>{/if}
      {#if !open.length && !forOthers}<p class="appeal-note">{t('appeals_waiting_none')}</p>{/if}
      <ul class="appeal-list">
        {#each open as one (one.id)}
          <li class="appeal-item" data-testid={`appeal-open-${one.id}`}>
            <strong>{one.appellantName ?? t('appeal_someone')} · {what(one.action)}</strong>
            <small>{one.serverName} · {when(one.decidedAt)}</small>
            {#if one.reason}<p>{t('appeal_moderator_reason')}: {one.reason}</p>{/if}
            <p>{one.statement}</p>
            {#if writing === one.id}
              <p class="appeal-note">{t('appeal_review_hint')}</p>
              <label class="appeal-field">{t('appeal_answer_field')}
                <textarea class="field-input" rows="2" maxlength="1000" bind:value={text}></textarea>
              </label>
              <div class="appeal-actions">
                {#each ['mistaken', 'disproportionate', 'new_information'] as reason (reason)}
                  <button type="button" class="btn btn--secondary" disabled={busy} data-testid={`appeal-${reason}`} onclick={() => decide(one, reason)}>{REASONS[reason]}</button>
                {/each}
                <button type="button" class="btn btn--secondary" disabled={busy} data-testid="appeal-correct" onclick={() => decide(one, 'decision_correct')}>{t('appeal_correct')}</button>
                <button type="button" class="btn btn--secondary" disabled={busy} onclick={() => write(null)}>{t('appeal_cancel')}</button>
              </div>
            {:else}
              <button type="button" class="btn btn--secondary" onclick={() => write(one.id)}>{t('appeal_review')}</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if !serverId}
      <h3 class="field-label">{t('decisions_about_me')}</h3>
      {#if !mine.length}<p class="appeal-note" data-testid="appeals-none">{t('decisions_none')}</p>{/if}
      <ul class="appeal-list">
        {#each mine as one (one.id)}
          <li class="appeal-item" data-testid={`decision-${one.id}`}>
            <strong>{what(one.action)} · {one.serverName}</strong>
            <small>{when(one.at)}</small>
            {#if one.reason}<p>{t('appeal_moderator_reason')}: {one.reason}</p>{/if}
            {#if one.appeal}
              <p><b>{STATES[one.appeal.state] ?? t('appeal_waiting')}</b>{#if one.appeal.reasonCode && REASONS[one.appeal.reasonCode]}{' — '}{REASONS[one.appeal.reasonCode]}{/if}</p>
              {#if one.appeal.statement}<p>{t('appeal_mine')}: {one.appeal.statement}</p>{/if}
              {#if one.appeal.answer}<p>{t('appeal_answered')}: {one.appeal.answer}</p>{/if}
              {#if one.appeal.state === 'submitted'}
                <button type="button" class="btn btn--secondary" disabled={busy} onclick={() => withdraw(one.appeal!.id)}>{t('appeal_withdraw')}</button>
              {/if}
            {:else if one.until <= Date.now()}
              <p class="appeal-note">{t('appeal_too_late')}</p>
            {:else if writing === one.id}
              <form onsubmit={(e) => { e.preventDefault(); appeal(one.id); }}>
                <p class="appeal-note">{t('appeal_hint')}</p>
                <label class="appeal-field">{t('appeal_text_field')}
                  <textarea class="field-input" rows="4" maxlength="2000" bind:value={text}></textarea>
                </label>
                <div class="appeal-actions">
                  <button type="submit" class="btn btn--primary" disabled={busy}>{t('appeal_send')}</button>
                  <button type="button" class="btn btn--secondary" disabled={busy} onclick={() => write(null)}>{t('appeal_cancel')}</button>
                </div>
              </form>
            {:else}
              <p class="appeal-note">{t('appeal_until', undefined, { date: when(one.until) })}</p>
              <button type="button" class="btn btn--secondary" onclick={() => write(one.id)}>{t('appeal_write')}</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}

<style>
  .appeal-note { margin: 6px 0; font-size: calc(13px * var(--font-scale, 1)); opacity: .8; }
  .appeal-list { list-style: none; margin: 8px 0 16px; padding: 0; display: grid; gap: 10px; }
  .appeal-item { border: 1px solid var(--border-subtle, rgba(255,255,255,.12)); border-radius: 8px; padding: 10px 12px; overflow-wrap: anywhere; }
  .appeal-item small { display: block; opacity: .75; }
  .appeal-item p { margin: 6px 0; font-size: calc(14px * var(--font-scale, 1)); }
  h3 { margin: 16px 0 6px; }
  .btn { padding: 7px 14px; border-radius: 6px; font-size: calc(14px * var(--font-scale, 1)); font-weight: 600; cursor: pointer; }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .btn--primary { border: 0; background: var(--brand-ink); color: var(--text-on-solid); }
  .btn--secondary { background: var(--bg-4); color: var(--text-primary); border: 1px solid var(--border-strong); }
  .btn--secondary:hover:not(:disabled) { background: var(--bg-hover); }
  .field-error { font-size: calc(13px * var(--font-scale, 1)); color: var(--danger); }
  textarea { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border-strong);
    background: var(--bg-4); color: var(--text-primary); font: inherit; resize: vertical; }
  .appeal-field { display: grid; gap: 4px; margin: 6px 0; font-size: calc(14px * var(--font-scale, 1)); }
  .appeal-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
</style>
