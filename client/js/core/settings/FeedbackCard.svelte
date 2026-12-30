<script lang="ts">
  // client/js/core/settings/FeedbackCard.svelte — feedback to the operators (server/routes/feedback.ts, directive 43).
  // The person sees every diagnostic before it is sent and can leave them out; the account goes with it only if
  // they allow an answer. What the server took out (an e-mail address, a token) is said back, never what it was.
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { locale } from '../i18n/index.ts';
  import { apiFetch } from '../api-fetch.ts';
  import { readStoredTheme } from '../theme-store.ts';

  const KINDS = ['problem', 'idea', 'praise'] as const;
  const AREAS = ['messages', 'voice', 'video', 'communities', 'settings', 'sign-in', 'games', 'accessibility', 'other'] as const;
  const MAX = 2000;

  let kind = $state<(typeof KINDS)[number]>('problem');
  let area = $state('');
  let text = $state('');
  let withDiagnostics = $state(true);
  let mayAnswer = $state(false);
  let busy = $state(false);
  let message = $state('');

  // Feedback the person allowed to be answered about, with the answers: their support requests.
  interface Reply { id: string; fromSupport: boolean; body: string; createdAt: number }
  interface Ticket { id: string; kind: string; body: string; createdAt: number; closedAt: number | null; unread: boolean; replies: Reply[] }
  let tickets = $state<Ticket[]>([]);
  let open = $state<string | null>(null);
  let answer = $state('');
  let ticketMessage = $state('');

  async function loadTickets(): Promise<void> {
    try {
      const res = await apiFetch('/api/feedback/mine');
      if (res.ok) tickets = ((await res.json()) as { items: Ticket[] }).items;
    } catch { /* the list stays as it was; sending still works */ }
  }

  async function toggle(ticket: Ticket): Promise<void> {
    open = open === ticket.id ? null : ticket.id;
    answer = '';
    ticketMessage = '';
    if (open && ticket.unread) {
      ticket.unread = false;
      await apiFetch(`/api/feedback/${encodeURIComponent(ticket.id)}/seen`, { method: 'POST' }).catch(() => undefined);
    }
  }

  async function sendAnswer(event: SubmitEvent, ticket: Ticket): Promise<void> {
    event.preventDefault();
    if (busy || !answer.trim()) return;
    busy = true;
    try {
      const res = await apiFetch(`/api/feedback/${encodeURIComponent(ticket.id)}/replies`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: answer }),
      });
      if (res.ok) { answer = ''; ticketMessage = ''; await loadTickets(); }
      else ticketMessage = t('feedback_failed', 'Gönderilemedi. Biraz sonra tekrar deneyin.');
    } catch {
      ticketMessage = t('feedback_failed', 'Gönderilemedi. Biraz sonra tekrar deneyin.');
    } finally {
      busy = false;
    }
  }

  onMount(() => { void loadTickets(); });

  /** Named facts only, in the shapes the server accepts; never an identifier. */
  function diagnosticsNow(): Record<string, string> {
    const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
    const browser = /Edg\/(\d+)/.exec(ua) ? `Edge ${/Edg\/(\d+)/.exec(ua)![1]}`
      : /Firefox\/(\d+)/.exec(ua) ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`
      : /Chrome\/(\d+)/.exec(ua) ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}`
      : /Version\/(\d+).*Safari/.exec(ua) ? `Safari ${/Version\/(\d+).*Safari/.exec(ua)![1]}` : '';
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS'
      : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
    const width = typeof window === 'undefined' ? 0 : window.innerWidth;
    const out: Record<string, string> = {
      platform: /Electron\//.test(ua) ? 'desktop' : 'web',
      locale: String(locale.current),
      screen: width < 640 ? 'small' : width < 1200 ? 'medium' : 'large',
      connection: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'online',
      theme: readStoredTheme() ?? 'system',
    };
    if (browser) out.browser = browser;
    if (os) out.os = os;
    return out;
  }

  const diagnostics = $derived(diagnosticsNow());
  const areaLabels: Record<(typeof AREAS)[number], string> = $derived({
    messages: t('feedback_area_messages', 'Mesajlar'),
    voice: t('feedback_area_voice', 'Sesli'),
    video: t('feedback_area_video', 'Görüntülü'),
    communities: t('feedback_area_communities', 'Topluluklar'),
    settings: t('feedback_area_settings', 'Ayarlar'),
    'sign-in': t('feedback_area_sign_in', 'Giriş'),
    games: t('feedback_area_games', 'Oyunlar'),
    accessibility: t('feedback_area_accessibility', 'Erişilebilirlik'),
    other: t('feedback_area_other', 'Başka bir şey'),
  });
  const labels: Record<string, string> = $derived({
    platform: t('feedback_diag_platform', 'Uygulama'),
    browser: t('feedback_diag_browser', 'Tarayıcı'),
    os: t('feedback_diag_os', 'Sistem'),
    locale: t('feedback_diag_locale', 'Dil'),
    screen: t('feedback_diag_screen', 'Ekran boyutu'),
    connection: t('feedback_diag_connection', 'Bağlantı'),
    theme: t('feedback_diag_theme', 'Tema'),
  });

  async function send(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!text.trim()) { message = t('feedback_empty', 'Önce birkaç kelime yazın.'); return; }
    busy = true;
    message = '';
    try {
      const res = await apiFetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, area: area || null, text, mayAnswer, diagnostics: withDiagnostics ? diagnostics : null }),
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({})) as { removed?: Record<string, number> };
        const removed = Object.values(body.removed ?? {}).reduce((a, b) => a + b, 0);
        message = removed > 0
          ? t('feedback_sent_removed', 'Teşekkürler, gönderildi. Önce {count} kişisel bilgi çıkarıldı.', { count: removed })
          : t('feedback_sent', 'Teşekkürler, gönderildi.');
        text = '';
        if (mayAnswer) await loadTickets();
      } else if (res.status === 429) {
        message = t('feedback_too_many', 'Bu saat içinde çok geri bildirim gönderdiniz. Daha sonra tekrar deneyin.');
      } else {
        message = t('feedback_failed', 'Gönderilemedi. Biraz sonra tekrar deneyin.');
      }
    } catch {
      message = t('feedback_failed', 'Gönderilemedi. Biraz sonra tekrar deneyin.');
    } finally {
      busy = false;
    }
  }
</script>

<div class="ui-card feedback-card" data-testid="feedback-card">
  <h3>{t('feedback_title', 'Geri bildirim gönder')}</h3>
  <p class="field-note">{t('feedback_intro', 'Bridge’i işletenlere neyin iyi çalışıp neyin çalışmadığını anlatın. E-posta adresleri, telefon numaraları, kodlar ve anahtarlar saklanmadan önce çıkarılır.')}</p>
  <form class="feedback-form" onsubmit={send}>
    <label class="field-label" for="feedback-kind">{t('feedback_kind', 'Ne hakkında?')}</label>
    <select id="feedback-kind" class="field-input" bind:value={kind}>
      <option value="problem">{t('feedback_kind_problem', 'Bir sorun')}</option>
      <option value="idea">{t('feedback_kind_idea', 'Bir fikir')}</option>
      <option value="praise">{t('feedback_kind_praise', 'Beğendiğim bir şey')}</option>
    </select>
    <label class="field-label" for="feedback-area">{t('feedback_area', 'Bridge’in neresinde?')}</label>
    <select id="feedback-area" class="field-input" bind:value={area}>
      <option value="">{t('feedback_area_none', 'Emin değilim')}</option>
      {#each AREAS as a (a)}<option value={a}>{areaLabels[a]}</option>{/each}
    </select>
    <label class="field-label" for="feedback-text">{t('feedback_text', 'Geri bildiriminiz')}</label>
    <textarea id="feedback-text" class="field-input" rows="4" maxlength={MAX} bind:value={text}></textarea>
    <label class="feedback-check"><input type="checkbox" bind:checked={withDiagnostics} /> {t('feedback_with_diag', 'Cihazımla ilgili bu bilgileri ekle')}</label>
    {#if withDiagnostics}
      <dl class="feedback-diag" data-testid="feedback-diagnostics">
        {#each Object.entries(diagnostics) as [key, value] (key)}<dt>{labels[key] ?? key}</dt><dd>{value}</dd>{/each}
      </dl>
    {/if}
    <label class="feedback-check"><input type="checkbox" bind:checked={mayAnswer} /> {t('feedback_may_answer', 'Bu konuda bana yanıt verebilirsiniz (hesabım da gönderilir)')}</label>
    <button type="submit" class="btn btn-primary" disabled={busy}>{t('feedback_send', 'Gönder')}</button>
  </form>
  <p class="field-note" role="status" aria-live="polite">{message}</p>

  {#if tickets.length > 0}
    <h4>{t('feedback_mine_title', 'Talepleriniz')}</h4>
    <ul class="feedback-tickets" data-testid="feedback-tickets">
      {#each tickets as ticket (ticket.id)}
        <li>
          <button type="button" class="feedback-ticket" aria-expanded={open === ticket.id} onclick={() => toggle(ticket)}>
            <span class="feedback-ticket-text">{ticket.body}</span>
            <span class="feedback-ticket-state">
              {#if ticket.unread}{t('feedback_state_new_answer', 'Yeni yanıt')}
              {:else if ticket.closedAt}{t('feedback_state_closed', 'Kapandı')}
              {:else if ticket.replies.some((r) => r.fromSupport)}{t('feedback_state_answered', 'Yanıtlandı')}
              {:else}{t('feedback_state_waiting', 'Yanıt bekleniyor')}{/if}
            </span>
          </button>
          {#if open === ticket.id}
            <ol class="feedback-replies">
              {#each ticket.replies as r (r.id)}
                <li class:from-support={r.fromSupport}><strong>{r.fromSupport ? t('feedback_from_support', 'Destek') : t('feedback_from_you', 'Siz')}</strong> {r.body}</li>
              {/each}
            </ol>
            <form class="feedback-answer" onsubmit={(e) => sendAnswer(e, ticket)}>
              <label class="field-label" for={`feedback-answer-${ticket.id}`}>{t('feedback_answer_label', 'Yanıt')}</label>
              <textarea id={`feedback-answer-${ticket.id}`} class="field-input" rows="2" maxlength={MAX} bind:value={answer}></textarea>
              <button type="submit" class="btn btn-secondary" disabled={busy}>{t('feedback_send', 'Gönder')}</button>
            </form>
            <p class="field-note" role="status">{ticketMessage}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
.feedback-form { display: flex; flex-direction: column; gap: 6px; }
.feedback-check { display: flex; gap: 8px; align-items: center; min-height: 32px; }
.feedback-diag { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0 0 4px 26px; font-size: 0.9em; }
.feedback-diag dt { color: var(--text-muted, inherit); }
.feedback-diag dd { margin: 0; }
.feedback-tickets, .feedback-replies { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.feedback-ticket { display: flex; justify-content: space-between; gap: 8px; width: 100%; text-align: start; background: none; border: 1px solid var(--border, rgba(120,120,255,0.18)); border-radius: 6px; padding: 6px 8px; color: inherit; cursor: pointer; }
.feedback-ticket-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.feedback-ticket-state { flex: none; color: var(--text-muted, inherit); }
.feedback-replies { margin: 6px 0; }
.feedback-replies .from-support { padding-inline-start: 8px; border-inline-start: 2px solid var(--brand, #2d9cdb); }
.feedback-answer { display: flex; flex-direction: column; gap: 4px; }
</style>
