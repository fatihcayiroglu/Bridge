<!-- client/js/core/settings/tabs/SessionsPart.svelte — the places where this account is signed in, one by one. The server
     decides what is open and ends it; nothing leaves this list before the server says so. -->
<script lang="ts">
  import { tick } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { apiFetch } from '../../api-fetch.ts';
  import { logout } from '../../auth-compat.ts';
  import { getAPI } from '../../globals.ts';
  import { answerCode, type Answered } from '../../pairing.ts';
  import { agoOf, clientIcon, clientKind, clientName, timeOf } from '../session-names.ts';
  import { forgetOn, type Change } from './change.ts';
  import PairScan, { canScan } from './PairScan.svelte';

  export interface Session {
    id: string; client: string | null; startedAt: number | null; usedAt: number | null; current: boolean;
    /** Marked by the owner as their own device (migration 145); a record only, no rule of signing in changes. */
    trusted?: boolean; name?: string | null; trustedAt?: number | null;
  }
  let { sessions, failed, notice, change: changed = null, reload }: { sessions: Session[]; failed: boolean; notice: string | null; change?: Change | null; reload: () => Promise<void> } = $props();
  const API = getAPI();

  /** Ended here, and gone from the list before the new one has come. */
  let gone = $state<string[]>([]);
  let all  = $state(false);
  const FEW = 6;
  const listed = $derived(sessions.filter((one) => !gone.includes(one.id))
    .sort((a, b) => Number(b.current) - Number(a.current) || (b.usedAt ?? 0) - (a.usedAt ?? 0)));

  let ending = $state<string | null>(null);
  let said   = $state<string | null>(null);
  /** Which ending waits for a second press: the id of a session, or `others`. */
  let asked  = $state<string | null>(null);
  const askOthers = $derived(asked === 'others');
  let error  = $state<string | null>(null);

  $effect(() => forgetOn(changed, 'sessions', () => { said = error = asked = paired = null; }));

  async function end(id?: string): Promise<void> {
    if (ending) return;
    const what = id ?? 'others';
    if (asked !== what) { asked = what; said = null; return; }
    asked = null;
    ending = what;
    error = said = null;
    try {
      const res = await apiFetch(`${API}/api/me/sessions${id ? `/${encodeURIComponent(id)}` : ''}`, { method: 'DELETE' });
      // 404: it has ended meanwhile, and the new list shows that.
      if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      gone = [...gone, ...(id ? [id] : listed.filter((one) => !one.current).map((one) => one.id))];
      said = id ? t('sec_session_ended') : t('sec_sessions_ended_others');
      await reload();
    } catch { error = t('sec_logout_all_failed', 'Diğer cihazlardaki oturumlar kapatılamadı. Tekrar dene.'); }
    finally { ending = null; }
  }

  // ── Trusted devices (D10-04-12) ──────────────────────────────────────────────────────────────────────────────────
  // The owner marks the sessions they recognise, under a name if they like. The server asks for a fresh proof first
  // (apiFetch shows it) and tells every open session. A mark changes no rule of signing in.
  const NAME_MAX = 40;
  let naming = $state<string | null>(null);
  let nameText = $state('');
  let marking = $state<string | null>(null);
  const nameBad = $derived([...nameText.trim()].length > NAME_MAX || /[\p{Cc}\p{Cf}]/u.test(nameText));
  const anyTrusted = $derived(listed.some((one) => one.trusted));
  const untrustedOthers = $derived(listed.filter((one) => !one.current && !one.trusted));
  const shownName = (one: Session): string => (one.trusted && one.name) || clientName(one.client);

  function startNaming(one: Session): void { naming = one.id; nameText = one.name ?? ''; said = error = null; asked = null; }

  async function mark(one: Session): Promise<void> {
    if (marking || nameBad) return;
    marking = one.id; error = said = null;
    try {
      const res = await apiFetch(`${API}/api/me/sessions/${encodeURIComponent(one.id)}/trust`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nameText.trim() || null }),
      });
      if (res.status === 400) { error = t('td_name_bad', 'Ad en fazla 40 karakterlik tek bir satır olabilir.'); return; }
      // 403: the proof was not given; nothing changed and nothing more is said.
      if (res.status === 403) return;
      if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      naming = null;
      said = res.ok ? t('td_marked', 'Cihazın olarak işaretlendi. Açık oturumlarının hepsine bildirildi.') : null;
      await reload();
    } catch { error = t('td_failed', 'Değiştirilemedi. Tekrar dene.'); }
    finally { marking = null; }
  }

  async function unmark(one: Session): Promise<void> {
    if (marking) return;
    marking = one.id; error = said = null;
    try {
      const res = await apiFetch(`${API}/api/me/sessions/${encodeURIComponent(one.id)}/trust`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      said = t('td_unmarked', 'İşaret kaldırıldı.');
      await reload();
    } catch { error = t('td_failed', 'Değiştirilemedi. Tekrar dene.'); }
    finally { marking = null; }
  }

  async function endUntrusted(): Promise<void> {
    if (ending) return;
    if (asked !== 'untrusted') { asked = 'untrusted'; said = null; return; }
    asked = null;
    ending = 'untrusted';
    error = said = null;
    try {
      const res = await apiFetch(`${API}/api/me/sessions?untrusted=1`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      gone = [...gone, ...untrustedOthers.map((one) => one.id)];
      said = t('td_untrusted_ended', 'Cihazın olarak işaretlenmeyen oturumlar kapatıldı.');
      await reload();
    } catch { error = t('sec_logout_all_failed', 'Diğer cihazlardaki oturumlar kapatılamadı. Tekrar dene.'); }
    finally { ending = null; }
  }

  // A new device shows a code; here it is typed and the device let in.
  let pairCode = $state('');
  let pairing  = $state(false);
  let paired   = $state<Answered | null>(null);
  let scanning = $state(false);
  let codeField = $state<HTMLInputElement>();
  async function endScan(said: Answered | null = null): Promise<void> {
    scanning = false; paired = said;
    await tick();
    codeField?.focus();
  }
  async function scanned(code: string): Promise<void> { pairCode = code; await endScan(); await pair(); }
  async function pair(): Promise<void> {
    if (pairing || !pairCode.trim()) return;
    pairing = true; paired = null;
    paired = await answerCode(pairCode);
    pairing = false;
    if (paired.ok) { pairCode = ''; await reload(); }
  }

  // Two steps, so that a slip of the finger signs nobody out everywhere.
  let everywhere = $state<'kapali' | 'onay' | 'calisiyor'>('kapali');
  let everywhereError = $state<string | null>(null);
  async function endEverywhere(): Promise<void> {
    if (everywhere !== 'onay') { everywhere = 'onay'; everywhereError = null; return; }
    everywhere = 'calisiyor';
    try {
      const res = await apiFetch(`${API}/api/logout-all`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      logout();
    } catch {
      everywhereError = t('sec_logout_all_failed', 'Diğer cihazlardaki oturumlar kapatılamadı. Tekrar dene.');
      everywhere = 'kapali';
    }
  }
</script>

<section class="ui-card" data-testid="sec-sessions">
  <h3>{t('sec_sessions_title', 'Oturumlar')}</h3>
  <p class="ui-text">{t('sec_sessions_desc', 'Tüm cihazlarda çıkış, bu hesabın diğer telefon ve tarayıcılardaki oturumlarını da sonlandırır ve oradaki bildirimleri durdurur.')}</p>
  {#if notice}<p class="ui-note ui-note--warn" role="status" data-testid="sec-sessions-notice">{notice}</p>{/if}
  {#if failed}
    <p class="ui-note ui-note--bad" role="alert" data-testid="sec-sessions-failed">{t('ui_sunucuya_ulasilamadi')}</p>
    <div class="ui-actions"><button type="button" class="ui-btn" onclick={() => void reload()} data-testid="sec-sessions-retry">{t('retry')}</button></div>
  {/if}
  {#if listed.length}
    <p class="ui-text">{t('sec_sessions_unsure', 'Tanımadığın bir oturum görürsen onu kapat ve parolanı değiştir.')}</p>
    <p class="ui-text" data-testid="sec-trust-help">{t('td_help', 'Tanıdığın cihazları işaretle; tanımadığın bir oturum böylece hemen göze çarpar. İşaret, girişi kolaylaştırmaz.')}</p>
    <ul class="ui-list" data-testid="sec-session-list">
      {#each all ? listed : listed.slice(0, FEW) as session (session.id)}
        <li class="ui-item">
          <span class="ui-item-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d={clientIcon(session.client)} /></svg></span>
          <span class="ui-item-text">
            <strong>{shownName(session)}</strong>
            {#if session.trusted && session.name}<small>{clientName(session.client)}</small>{/if}
            {#if clientKind(session.client)}<small>{clientKind(session.client)}</small>{/if}
            <small title={session.usedAt ? timeOf(session.usedAt) : undefined}>{t('sec_session_times', 'Açılış: {start} · Son kullanım: {used}', { start: timeOf(session.startedAt), used: session.usedAt ? agoOf(session.usedAt) : '—' })}</small>
          </span>
          {#if session.trusted}<span class="ui-badge ui-badge--on" data-testid="sec-session-trusted">{t('td_badge', 'Cihazın')}</span>{/if}
          <div class="ui-actions">
            {#if session.trusted}
              <button type="button" class="ui-btn" onclick={() => startNaming(session)} disabled={!!marking} data-testid="sec-session-rename">{t('td_rename', 'Adını değiştir')}</button>
              <button type="button" class="ui-btn" onclick={() => void unmark(session)} disabled={!!marking} aria-busy={marking === session.id}
                aria-label={`${t('td_unmark', 'İşareti kaldır')}: ${shownName(session)}`} data-testid="sec-session-unmark">{t('td_unmark', 'İşareti kaldır')}</button>
            {:else}
              <button type="button" class="ui-btn" onclick={() => startNaming(session)} disabled={!!marking}
                aria-label={t('td_mark_aria', '{client} oturumunu cihazın olarak işaretle', { client: clientName(session.client) })} data-testid="sec-session-mark">{t('td_mark', 'Cihazım olarak işaretle')}</button>
            {/if}
          </div>
          {#if naming === session.id}
            <form class="trust-name" onsubmit={(event) => { event.preventDefault(); void mark(session); }} data-testid="sec-session-name-form">
              <label class="ui-label" for={`sec-trust-name-${session.id}`}>{t('td_name_label', 'Bu cihazın adı (isteğe bağlı)')}</label>
              <div class="row">
                <input class="ui-input" id={`sec-trust-name-${session.id}`} type="text" maxlength={NAME_MAX * 2} bind:value={nameText}
                  placeholder={t('td_name_placeholder', 'Örneğin: İş bilgisayarım')} aria-invalid={nameBad} data-testid="sec-session-name" />
                <button type="submit" class="ui-btn" disabled={!!marking || nameBad} aria-busy={marking === session.id} data-testid="sec-session-name-save">{t('td_save', 'Kaydet')}</button>
                <button type="button" class="ui-btn" onclick={() => { naming = null; }} data-testid="sec-session-name-cancel">{t('sec_cancel', 'Vazgeç')}</button>
              </div>
              {#if nameBad}<p class="ui-note ui-note--bad" role="alert">{t('td_name_bad', 'Ad en fazla 40 karakterlik tek bir satır olabilir.')}</p>{/if}
            </form>
          {/if}
          {#if session.current}
            <span class="ui-badge ui-badge--on">{t('sec_session_this', 'Bu oturum')}</span>
          {:else}
            {@const asks = asked === session.id}
            {@const does = asks ? t('sec_session_end_confirm') : t('sec_session_end', 'Oturumu kapat')}
            <div class="ui-actions">
              <button type="button" class="ui-btn" class:ui-btn--danger-solid={asks} onclick={() => void end(session.id)} disabled={!!ending} aria-busy={ending === session.id}
                aria-label={`${does}: ${clientName(session.client)}, ${timeOf(session.startedAt)}`} data-testid="sec-session-end">{does}</button>
              {#if asks}
                <button type="button" class="ui-btn" onclick={() => { asked = null; }} data-testid="sec-session-end-cancel">{t('sec_cancel', 'Vazgeç')}</button>
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
    {#if !all && listed.length > FEW}
      <div class="ui-actions"><button type="button" class="ui-btn" onclick={() => { all = true; }} data-testid="sec-sessions-all">{t('sec_sessions_show_all', undefined, { count: listed.length })}</button></div>
    {/if}
  {/if}
  {#if said}<p class="ui-note ui-note--good" role="status" data-testid="sec-sessions-said">{said}</p>{/if}
  {#if error}<p class="ui-note ui-note--bad" role="alert" data-testid="sec-sessions-error">{error}</p>{/if}
  <div class="ui-actions">
    {#if anyTrusted && untrustedOthers.length}
      {@const asksUntrusted = asked === 'untrusted'}
      <button type="button" class="ui-btn" class:ui-btn--danger-solid={asksUntrusted} onclick={() => void endUntrusted()} disabled={!!ending} aria-busy={ending === 'untrusted'} data-testid="sec-sessions-end-untrusted">
        {asksUntrusted ? t('td_end_untrusted_confirm', 'Onayla: cihazın olarak işaretlenmeyen oturumları kapat') : t('td_end_untrusted', 'Cihazım olmayanları kapat')}
      </button>
      {#if asksUntrusted}
        <button type="button" class="ui-btn" onclick={() => { asked = null; }} data-testid="sec-sessions-end-untrusted-cancel">{t('sec_cancel', 'Vazgeç')}</button>
      {/if}
    {/if}
    {#if listed.some((session) => !session.current)}
      <button type="button" class="ui-btn" class:ui-btn--danger-solid={askOthers} onclick={() => void end()} disabled={!!ending} aria-busy={ending === 'others'} data-testid="sec-sessions-end-others">
        {askOthers ? t('sec_sessions_end_others_confirm') : t('sec_sessions_end_others', 'Diğer oturumları kapat')}
      </button>
      {#if askOthers}
        <button type="button" class="ui-btn" onclick={() => { asked = null; }} data-testid="sec-sessions-end-others-cancel">{t('sec_cancel', 'Vazgeç')}</button>
      {/if}
    {/if}
    <button type="button" class="ui-btn leave" onclick={() => logout()} data-testid="sec-logout">{t('settings_logout', 'Çıkış yap')}</button>
    <button type="button" class="ui-btn" class:ui-btn--danger={everywhere === 'kapali'} class:ui-btn--danger-solid={everywhere !== 'kapali'} onclick={endEverywhere}
      disabled={everywhere === 'calisiyor'} aria-busy={everywhere === 'calisiyor'} data-testid="sec-logout-all">
      {everywhere === 'kapali' ? t('sec_logout_all', 'Tüm cihazlarda çıkış yap') : t('sec_logout_all_confirm', 'Onayla: tüm cihazlarda çıkış yap')}
    </button>
    {#if everywhere === 'onay'}
      <button type="button" class="ui-btn" onclick={() => { everywhere = 'kapali'; }} data-testid="sec-logout-all-cancel">{t('sec_cancel', 'Vazgeç')}</button>
    {/if}
  </div>
  <form class="pair" onsubmit={(event) => { event.preventDefault(); void pair(); }}>
    <label class="ui-label" for="sec-pair-code">{t('pair_enter')}</label>
    <p class="ui-text" id="sec-pair-help">{t('pair_enter_help')}</p>
    {#if scanning}
      <PairScan found={(code) => void scanned(code)} failed={() => void endScan({ ok: false, text: t('pair_camera_failed') })} stop={() => void endScan()} />
    {:else}
    <div class="row">
      <input class="ui-input" id="sec-pair-code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="256" bind:this={codeField} placeholder="BCDF-GHJK"
        aria-describedby="sec-pair-help" bind:value={pairCode} data-testid="sec-pair-code" />
      <button type="submit" class="ui-btn" disabled={pairing || !pairCode.trim()} aria-busy={pairing} data-testid="sec-pair-go">{t('pair_continue')}</button>
      {#if canScan()}<button type="button" class="ui-btn" onclick={() => { paired = null; scanning = true; }} disabled={pairing} data-testid="sec-pair-scan">{t('pair_scan')}</button>{/if}
    </div>
    {/if}
    {#if paired}<p class={`ui-note ${paired.ok ? 'ui-note--good' : 'ui-note--bad'}`} role={paired.ok ? 'status' : 'alert'} data-testid="sec-pair-said">{paired.text}</p>{/if}
  </form>
  {#if everywhereError}<p class="ui-note ui-note--bad" role="alert" data-testid="sec-logout-all-error">{everywhereError}</p>{/if}
</section>

<style>
  .trust-name { flex-basis: 100%; margin-top: 8px; }
  .pair { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border); }
  .row { display: flex; flex-wrap: wrap; gap: 8px; }
  .row .ui-input { flex: 1 1 160px; width: auto; }
  /* Wide settings have this at the foot of their sidebar already (SettingsModal.svelte, same width). */
  @media (min-width: 721px) { .leave { display: none; } }
  /* A long list is only laid out where it is looked at. Not the first ones (FEW): a guessed height that turns out to be another
     one moves the buttons below from under the finger. */
  .ui-item:nth-child(n + 7) { content-visibility: auto; contain-intrinsic-size: auto 61px; }
</style>
