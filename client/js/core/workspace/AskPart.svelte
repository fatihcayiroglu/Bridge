<script lang="ts">
  // client/js/core/workspace/AskPart.svelte — a question to the pages of a community (D10-13-12). The server finds the
  // pages that fit in the channels this person may read; with AI it answers from them and names them as [1], [2]. Without
  // an answer the same pages are shown. Whether the pages went to an AI provider is said, page by page as the server says.
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.js';
  import { askNote, askRefusal, answerParts, type AskReply } from './ask.ts';

  interface Props { serverId: string; channelId: string; onOpen: (pageId: string) => void }
  let { serverId, channelId, onOpen }: Props = $props();

  let question = $state('');
  let busy = $state(false);
  let problem = $state('');
  let reply = $state<AskReply | null>(null);
  let asked = 0;

  async function send(): Promise<void> {
    const text = question.trim();
    if (text.length < 3 || text.length > 300) { problem = t('ka_short'); return; }
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!fetcher || !serverId) { problem = t('ka_error'); return; }
    const mine = ++asked;
    busy = true; problem = '';
    try {
      const r = await fetcher(`/api/servers/${encodeURIComponent(serverId)}/workspace/ask`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: text }) });
      const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (mine !== asked) return;
      if (r.ok) reply = body as unknown as AskReply;
      else { reply = null; problem = askRefusal(r.status); }
    } catch {
      if (mine === asked) { reply = null; problem = askRefusal(0); }
    } finally {
      if (mine === asked) busy = false;
    }
  }
</script>

<section class="ka" aria-label={t('ka_open')}>
  <form class="pg-add" onsubmit={(e) => { e.preventDefault(); void send(); }}>
    <input type="text" bind:value={question} maxlength="300" aria-label={t('ka_question')} placeholder={t('ka_placeholder')} data-testid="ka-question" />
    <button type="submit" class="main" disabled={busy || question.trim().length < 3}>{t('ka_go')}</button>
  </form>
  {#if busy}<p class="pg-muted" role="status">{t('ka_wait')}</p>{/if}
  {#if problem}<p class="pg-muted" role="alert">{problem}</p>{/if}
  {#if reply && !busy}
    {#if reply.answer}
      <p class="ka-answer" data-testid="ka-answer">{#each answerParts(reply.answer, reply.sources.length) as part, i (i)}{#if part.n}<sup>[{part.n}]</sup>{:else}{part.text}{/if}{/each}</p>
    {:else}
      <p class="pg-muted" role="status" data-testid="ka-note">{askNote(reply)}</p>
    {/if}
    {#if reply.sources.length}
      <h4>{t('ka_sources')}</h4>
      <ol class="ka-sources">{#each reply.sources as s (s.pageId)}
        <li>{#if s.channelId === channelId}<button type="button" class="pg-open" onclick={() => onOpen(s.pageId)}>{s.title}<small>#{s.channelName} · {s.snippet}</small></button>
        {:else}<span class="pg-hit">{s.title} <small>#{s.channelName} · {s.snippet}</small></span>{/if}</li>
      {/each}</ol>
      {#if reply.sources.some((s) => s.sent)}<p class="pg-muted"><small>{t('ka_sent')}</small></p>{/if}
    {/if}
  {/if}
</section>

<style>
  .ka { display: grid; gap: 0.5rem; }
  .ka-answer { white-space: pre-wrap; margin: 0; }
  .ka-sources { margin: 0; padding-left: 1.5rem; }
  h4 { margin: 0.25rem 0 0; font-size: 0.9rem; }
</style>
