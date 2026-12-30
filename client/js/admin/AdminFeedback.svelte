<!-- client/js/admin/AdminFeedback.svelte -->
<!--
  Feedback people sent (server/routes/feedback.ts), for those with feedback.read. Open items first; support answers
  where the person allowed it and closes what is settled. `request` belongs to the panel's session.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t, localeTag } from '../core/i18n/reactive.svelte.ts';

  interface Item { _id: string; kind: string; area: string | null; body: string; diagnostics: Record<string, string> | null; createdAt: number; closedAt: number | null; mayAnswer: boolean }
  interface Reply { _id: string; fromSupport: boolean; body: string; createdAt: number }
  interface Props {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    notify: (message: string, kind: 'success' | 'error') => void;
    guard: (run: () => Promise<void>) => Promise<void>;
  }
  const { request, notify, guard }: Props = $props();

  let items = $state<Item[]>([]);
  let showClosed = $state(false);
  let open = $state<string | null>(null);
  let replies = $state<Reply[]>([]);
  let answer = $state('');
  let busy = $state(false);
  let ready = $state(false);

  const kindLabel = (kind: string): string => kind === 'problem' ? t('feedback_kind_problem', 'Bir sorun')
    : kind === 'idea' ? t('feedback_kind_idea', 'Bir fikir') : t('feedback_kind_praise', 'Beğendiğim bir şey');
  const when = (ts: number): string => new Date(ts).toLocaleString(localeTag(), { dateStyle: 'medium', timeStyle: 'short' });

  async function load(): Promise<void> {
    await guard(async () => {
      const res = await request(`/feedback?limit=100${showClosed ? '&closed=true' : ''}`);
      if (!res.ok) throw new Error(String(res.status));
      items = ((await res.json()) as { items: Item[] }).items;
      ready = true;
    });
  }

  async function expand(item: Item): Promise<void> {
    if (open === item._id) { open = null; return; }
    open = item._id;
    answer = '';
    replies = [];
    await guard(async () => {
      const res = await request(`/feedback/${encodeURIComponent(item._id)}`);
      if (!res.ok) throw new Error(String(res.status));
      replies = ((await res.json()) as { replies: Reply[] }).replies;
    });
  }

  async function reply(event: SubmitEvent, item: Item): Promise<void> {
    event.preventDefault();
    if (busy || !answer.trim()) return;
    busy = true;
    await guard(async () => {
      const res = await request(`/feedback/${encodeURIComponent(item._id)}/replies`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: answer }),
      });
      if (!res.ok) throw new Error(String(res.status));
      notify(t('adm_feedback_answered', 'Yanıt gönderildi.'), 'success');
      answer = '';
      open = null;
      await expand(item);
    });
    busy = false;
  }

  async function close(item: Item): Promise<void> {
    busy = true;
    await guard(async () => {
      const res = await request(`/feedback/${encodeURIComponent(item._id)}/close`, { method: 'POST' });
      if (!res.ok && res.status !== 404) throw new Error(String(res.status));
      await load();
    });
    busy = false;
  }

  onMount(() => { void load(); });
</script>

<div class="admin-feedback" data-testid="admin-feedback">
  <label class="feedback-closed"><input type="checkbox" bind:checked={showClosed} onchange={() => load()} /> {t('adm_feedback_show_closed', 'Kapanmış geri bildirimleri de göster')}</label>
  {#if ready && items.length === 0}
    <p class="field-note">{t('adm_feedback_none', 'Açık geri bildirim yok.')}</p>
  {/if}
  <ul class="feedback-items">
    {#each items as item (item._id)}
      <li class:closed={item.closedAt !== null}>
        <button type="button" class="feedback-item" aria-expanded={open === item._id} onclick={() => expand(item)}>
          <span class="feedback-kind">{kindLabel(item.kind)}{item.area ? ` · ${item.area}` : ''}</span>
          <span class="feedback-body">{item.body}</span>
          <span class="feedback-when">{when(item.createdAt)}</span>
        </button>
        {#if open === item._id}
          {#if item.diagnostics}
            <dl class="feedback-diag">{#each Object.entries(item.diagnostics) as [k, v] (k)}<dt>{k}</dt><dd>{v}</dd>{/each}</dl>
          {/if}
          <ol class="feedback-thread">
            {#each replies as r (r._id)}<li class:from-support={r.fromSupport}><strong>{r.fromSupport ? t('feedback_from_support', 'Destek') : t('adm_feedback_person', 'Kişi')}</strong> {r.body}</li>{/each}
          </ol>
          {#if item.mayAnswer}
            <form class="feedback-reply" onsubmit={(e) => reply(e, item)}>
              <label class="field-label" for={`adm-feedback-${item._id}`}>{t('feedback_answer_label', 'Yanıt')}</label>
              <textarea id={`adm-feedback-${item._id}`} class="field-input" rows="3" maxlength="2000" bind:value={answer}></textarea>
              <button type="submit" class="btn btn-primary" disabled={busy}>{t('feedback_send', 'Gönder')}</button>
            </form>
          {:else}
            <p class="field-note">{t('adm_feedback_no_answer', 'Kişi yanıt istemedi; kimin gönderdiğini kimse bilemez.')}</p>
          {/if}
          {#if item.closedAt === null}
            <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => close(item)}>{t('adm_feedback_close', 'İlgilenildi olarak işaretle')}</button>
          {/if}
        {/if}
      </li>
    {/each}
  </ul>
</div>

<style>
.admin-feedback { display: flex; flex-direction: column; gap: 8px; }
.feedback-items, .feedback-thread { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.feedback-item { display: grid; grid-template-columns: max-content 1fr max-content; gap: 8px; width: 100%; text-align: start; background: none; border: 1px solid var(--border, rgba(120,120,255,0.18)); border-radius: 6px; padding: 6px 8px; color: inherit; cursor: pointer; }
.feedback-body { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.feedback-kind, .feedback-when { color: var(--text-muted, inherit); }
.closed .feedback-item { opacity: 0.7; }
.feedback-diag { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 6px 0; }
.feedback-diag dd { margin: 0; }
.feedback-thread .from-support { padding-inline-start: 8px; border-inline-start: 2px solid var(--brand, #2d9cdb); }
.feedback-reply { display: flex; flex-direction: column; gap: 4px; margin: 6px 0; }
</style>
