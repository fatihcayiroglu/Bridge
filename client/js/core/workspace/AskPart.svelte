<script lang="ts">
  // client/js/core/workspace/AskPart.svelte — a question to the pages of a community (D10-13-12). The server finds the
  // pages that fit in the channels this person may read; with AI it answers from them and names them as [1], [2]. Without
  // an answer the same pages are shown. Whether the pages went to an AI provider is said, page by page as the server says.
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.js';
  import { askNote, askRefusal, answerParts, type AskReply } from './ask.ts';
  import { previewIn, type AiPreview } from '../ai/ai-preview.ts';

  interface Props { serverId: string; channelId: string; onOpen: (pageId: string) => void }
  let { serverId, channelId, onOpen }: Props = $props();

  let question = $state('');
  let busy = $state(false);
  let problem = $state('');
  let reply = $state<AskReply | null>(null);
  // D10-13-05/07: what would go to the AI service, shown before it goes; sent only with the person's yes to it.
  let preview = $state<AiPreview | null>(null);
  let previewChanged = $state(false);
  let asked = 0;
  /** The person's own switch (Settings > Privacy): off, the pages are shown and nothing is offered to send. */
  const aiForMe = (): boolean => BridgeRegistry.call<boolean>('getAiAssistanceEnabled') === true;

  async function send(consent?: string): Promise<void> {
    const text = question.trim();
    if (text.length < 3 || text.length > 300) { problem = t('ka_short'); return; }
    const fetcher = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!fetcher || !serverId) { problem = t('ka_error'); return; }
    const mine = ++asked;
    busy = true; problem = '';
    try {
      const r = await fetcher(`/api/servers/${encodeURIComponent(serverId)}/workspace/ask`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: text, ...(consent ? { consent } : {}) }) });
      const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (mine !== asked) return;
      // An answer that cannot be read is no answer; it is said like a broken line.
      if (r.ok && !Array.isArray(body.sources)) { reply = null; preview = null; problem = askRefusal(0); }
      else if (r.ok) {
        reply = body as unknown as AskReply;
        const next = aiForMe() ? previewIn(body) : null;
        // A yes that came back with a new preview means the pages changed in between: nothing was sent.
        previewChanged = !!consent && !!next;
        preview = next;
      } else { reply = null; preview = null; problem = askRefusal(r.status); }
    } catch {
      if (mine === asked) { reply = null; preview = null; problem = askRefusal(0); }
    } finally {
      if (mine === asked) busy = false;
    }
  }
</script>

<section class="ka" aria-label={t('ka_open')}>
  <form class="pg-add" onsubmit={(e) => { e.preventDefault(); preview = null; void send(); }}>
    <input type="text" bind:value={question} maxlength="300" aria-label={t('ka_question')} placeholder={t('ka_placeholder')} data-testid="ka-question" />
    <button type="submit" class="main" disabled={busy || question.trim().length < 3}>{t('ka_go')}</button>
  </form>
  {#if busy}<p class="pg-muted" role="status">{t('ka_wait')}</p>{/if}
  {#if problem}<p class="pg-muted" role="alert">{problem}</p>{/if}
  {#if reply && !busy}
    {#if reply.answer}
      <p class="ka-answer" data-testid="ka-answer">{#each answerParts(reply.answer, reply.sources.length) as part, i (i)}{#if part.n}<sup>[{part.n}]</sup>{:else}{part.text}{/if}{/each}</p>
    {:else if preview}
      <!-- Loaded only when there is something to show, so asking stays as quick to open as before. -->
      {#await import('../ai/AiSendPreview.svelte') then part}<part.default {preview} busy={busy} changed={previewChanged} onSend={(digest: string) => void send(digest)} onCancel={() => { preview = null; }} />{/await}
    {:else if reply.preview && !aiForMe()}
      <p class="pg-muted" role="status" data-testid="ka-note">{t('ka_ai_off_you')}</p>
    {:else if !reply.preview}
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
  h4 { margin: 0.25rem 0 0; font-size: calc(14.4px * var(--font-scale, 1)); }
</style>
