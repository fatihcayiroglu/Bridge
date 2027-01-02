<!-- client/js/core/e2ee/SealedConversation.svelte — an end-to-end encrypted conversation in the web client.
     The lines are opened on this browser's device and written by it (runtime.ts); the server sees only sealed bytes.
     The passkey is asked for only when the person presses the button. -->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { sealedRuntime, type Phase } from './runtime.ts';
  import { safetyCodeQr } from './safety-qr.ts';
  import type { Line, Standing, Trouble } from './courier.ts';

  interface Props {
    conversation: string;
    /** A conversation of two people (`a_b`); a group otherwise. */
    direct: boolean;
    /** The other person, for the safety code of a conversation of two. */
    otherUserId?: string | null;
    otherName?: string;
    /** Names of senders by user id. */
    nameOf?: (userId: string) => string;
  }
  let { conversation, direct, otherUserId = null, otherName = '', nameOf = (id) => id }: Props = $props();

  const runtime = sealedRuntime();
  let phase = $state<Phase>(runtime.phase);
  let standing = $state<Standing | null>(null);
  let trouble = $state<Trouble | null>(null);
  let lines = $state<Line[]>([]);
  let draft = $state('');
  let pending = $state<Array<{ nonce: string; text: string; failed: string | null }>>([]);
  let admitCode = $state('');
  let showSafety = $state(false);
  let safetyCode = $state('');
  let trust = $state<'verified' | 'unverified' | 'changed' | null>(null);
  let busy = $state(false);

  const troubleText: Record<Trouble, () => string> = {
    store: () => t('e2w_t_store', 'This browser could not keep the encrypted conversation.'),
    'not-reached': () => t('e2w_t_not_reached', 'The server could not be reached. It is tried again.'),
    'nobody-ready': () => t('e2w_t_nobody', 'Nobody else can read encrypted messages yet.'),
    'code-changed': () => t('e2w_t_code', 'A code is no longer the present one. Compare it again.'),
    'no-such-device': () => t('e2w_t_no_device', 'No device of yours has that code.'),
    'nothing-to-share': () => t('e2w_t_nothing', 'There is no encrypted conversation on this browser yet to let a device into.'),
    'not-done': () => t('e2w_t_not_done', 'That could not be done.'),
  };

  function merge(fresh: Line[]): void {
    const byPosition = new Map(lines.map((line) => [line.position, line]));
    for (const line of fresh) byPosition.set(line.position, line);
    lines = [...byPosition.values()].sort((a, b) => a.position - b.position);
    const sent = new Set(fresh.filter((l) => l.entry.state === 'said').map((l) => l.entry.text));
    pending = pending.filter((p) => p.failed !== null || !sent.has(p.text));
  }

  // Answers can come back out of order; only the last question's answer is shown.
  let trustAsked = 0;
  async function refreshTrust(): Promise<void> {
    if (!direct || !otherUserId || !runtime.courier) return;
    const asked = ++trustAsked;
    const answer = await runtime.courier.trust(conversation, otherUserId).catch(() => null);
    if (asked === trustAsked) trust = answer;
  }

  let stopWatch: (() => void) | null = null;
  let stopPhase: (() => void) | null = null;
  let stopTrouble: (() => void) | null = null;

  onMount(() => {
    stopPhase = runtime.onPhase((next) => {
      phase = next;
      if (next.phase === 'open') void load();
    });
    stopTrouble = runtime.onTrouble((kind) => { trouble = kind; });
    stopWatch = runtime.watch(conversation, direct, {
      lines: (fresh) => merge(fresh),
      standing: (next) => { standing = next; void refreshTrust(); },
      failed: (nonce, why) => { pending = pending.map((p) => (p.nonce === nonce ? { ...p, failed: why } : p)); },
    });
    void runtime.check();
  });

  onDestroy(() => { stopWatch?.(); stopPhase?.(); stopTrouble?.(); });

  async function load(): Promise<void> {
    if (!runtime.courier) return;
    merge(await runtime.courier.page(conversation, null).catch(() => []));
  }

  async function unlock(): Promise<void> {
    trouble = null;
    await runtime.unlock();
  }

  async function send(): Promise<void> {
    const text = draft.trim();
    if (!text || !runtime.courier) return;
    const nonce = `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    pending = [...pending, { nonce, text, failed: null }];
    draft = '';
    await runtime.courier.send(conversation, text, nonce);
  }

  async function admit(): Promise<void> {
    if (!runtime.courier || !admitCode.trim()) return;
    busy = true;
    trouble = null;
    await runtime.courier.admit(admitCode);
    admitCode = '';
    busy = false;
  }

  async function openSafety(): Promise<void> {
    if (!runtime.courier || !otherUserId) return;
    safetyCode = await runtime.courier.safetyCode(conversation, otherUserId).catch(() => '');
    showSafety = true;
  }

  async function decide(how: 'verify' | 'accept'): Promise<void> {
    if (!runtime.courier || !otherUserId) return;
    const code = safetyCode || await runtime.courier.safetyCode(conversation, otherUserId).catch(() => '');
    await runtime.courier.decide(conversation, otherUserId, code, how);
    showSafety = false;
    await refreshTrust();
  }

  async function again(how: 'restart' | 'rejoin'): Promise<void> {
    if (!runtime.courier) return;
    busy = true;
    await (how === 'restart' ? runtime.courier.restart(conversation) : runtime.courier.rejoin(conversation));
    busy = false;
  }

  function senderName(line: Line): string {
    const user = line.entry.sender?.user;
    if (!user) return '';
    return phase.phase === 'open' && user === phase.device.user ? t('e2w_you', 'You') : nameOf(user);
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void send();
    }
  }
</script>

<section class="sealed" aria-label={t('e2w_region', 'Encrypted conversation')}>
  {#if phase.phase === 'unavailable'}
    <p class="sealed-note" role="note">
      {phase.reason === 'no-module'
        ? t('e2w_no_module', 'Encrypted conversations cannot be read in this web app yet; use the Bridge desktop app.')
        : t('e2w_unsupported', 'This browser cannot use a passkey for encrypted conversations. Use another browser or the Bridge desktop app.')}
    </p>
  {:else if phase.phase === 'locked' || phase.phase === 'opening'}
    <div class="sealed-lock">
      <p>{t('e2w_unlock_note', 'This conversation is end-to-end encrypted. Your passkey gives this browser its key each time; nothing of it reaches the server.')}</p>
      {#if phase.phase === 'locked' && phase.trouble === 'no-prf'}
        <p class="sealed-trouble" role="alert">{t('e2w_no_prf', 'This passkey cannot give a key for encrypted conversations. Add a passkey from a device that can, or use the Bridge desktop app.')}</p>
      {:else if phase.phase === 'locked' && phase.trouble === 'cancelled'}
        <p class="sealed-trouble" role="alert">{t('e2w_cancelled', 'The passkey was not used. Try again when you are ready.')}</p>
      {:else if phase.phase === 'locked' && phase.trouble === 'failed'}
        <p class="sealed-trouble" role="alert">{t('e2w_open_failed', 'The encrypted conversations of this browser could not be opened.')}</p>
      {/if}
      <button type="button" class="btn btn-primary" onclick={() => void unlock()} disabled={phase.phase === 'opening'}>
        {phase.phase === 'opening' ? t('e2w_opening', 'Opening…') : t('e2w_unlock', 'Open with your passkey')}
      </button>
    </div>
  {:else}
    {#if trouble}<p class="sealed-trouble" role="alert">{troubleText[trouble]()}</p>{/if}
    {#if trust === 'changed'}
      <div class="sealed-standing" role="alert">
        <p>{t('e2w_changed', "{name}'s keys changed. Compare the safety code again before you write.", { name: otherName })}</p>
        <button type="button" class="btn btn-secondary" onclick={() => void openSafety()}>{t('e2w_safety', 'Safety code')}</button>
        <button type="button" class="btn btn-secondary" onclick={() => void decide('accept')}>{t('e2w_accept', 'Go on without comparing')}</button>
      </div>
    {/if}
    {#if standing === 'outside'}
      <div class="sealed-standing" role="status">
        <p>{t('e2w_outside', 'This browser is not let into this conversation yet. On one of your devices that is, type the code of this browser:')}</p>
        <p class="sealed-code" data-testid="sealed-own-code">{phase.code}</p>
      </div>
    {:else if standing === 'stopped' || standing === 'behind'}
      <div class="sealed-standing" role="status">
        <p>{standing === 'stopped'
          ? t('e2w_stopped', 'This conversation stopped on this browser after something that must not happen. You can begin it anew.')
          : t('e2w_behind', 'Messages this browser needs are no longer kept. Begin anew to go on.')}</p>
        <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => void again('restart')}>{t('e2w_restart', 'Begin anew')}</button>
      </div>
    {:else if standing === 'replaced'}
      <div class="sealed-standing" role="status">
        <p>{t('e2w_replaced', 'This conversation was begun anew on another device. Let this browser in again.')}</p>
        <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => void again('rejoin')}>{t('e2w_rejoin', 'Let in again')}</button>
      </div>
    {/if}

    <ol class="sealed-lines" aria-live="polite">
      {#each lines as line (line.position)}
        <li class="sealed-line" data-state={line.entry.state}>
          {#if line.entry.state === 'said'}
            <strong>{senderName(line)}</strong>
            <p>{line.entry.text}{#if line.entry.edited} <small>{t('e2w_edited', '(edited)')}</small>{/if}</p>
          {:else if line.entry.state === 'deleted'}
            <p class="sealed-muted">{t('e2w_deleted', 'Message deleted')}</p>
          {:else if line.entry.state === 'unreadable'}
            <p class="sealed-muted">{t('e2w_unreadable', 'This message cannot be read on this browser.')}</p>
          {/if}
        </li>
      {/each}
      {#each pending as one (one.nonce)}
        <li class="sealed-line pending" class:failed={one.failed !== null}>
          <strong>{t('e2w_you', 'You')}</strong>
          <p>{one.text}</p>
          <small role={one.failed ? 'alert' : undefined}>{one.failed ? t('dm_send_failed', 'Gönderilemedi.') : t('dm_sending', 'Gönderiliyor…')}</small>
        </li>
      {/each}
    </ol>

    {#if standing === 'active'}
      <form class="sealed-composer" onsubmit={(event) => { event.preventDefault(); void send(); }}>
        <textarea bind:value={draft} onkeydown={onKeydown} maxlength="4000" rows="1" placeholder={t('e2w_placeholder', 'Encrypted message…')} aria-label={t('e2w_placeholder', 'Encrypted message…')}></textarea>
        <button class="btn btn-primary" type="submit" disabled={!draft.trim()}>{t('dm_send', 'Gönder')}</button>
      </form>
    {/if}

    <details class="sealed-more">
      <summary>{t('e2w_more', 'Encryption on this browser')}</summary>
      {#if direct && otherUserId}
        <button type="button" class="btn btn-secondary" onclick={() => void openSafety()}>{t('e2w_safety', 'Safety code')}</button>
        {#if trust === 'verified'}<span class="sealed-verified">{t('e2w_verified', 'Compared')}</span>{/if}
      {/if}
      {#if showSafety}
        {@const qr = safetyCodeQr(safetyCode)}
        <div class="sealed-safety">
          <p>{t('e2w_safety_note', 'Compare this code with {name}, best face to face. If it is the same on both sides, mark it as compared.', { name: otherName })}</p>
          {#if qr}
            <svg class="sealed-qr" data-testid="sealed-safety-qr" role="img" aria-label={t('e2w_safety', 'Safety code')} viewBox={`0 0 ${qr.size + 8} ${qr.size + 8}`} shape-rendering="crispEdges">
              <rect width={qr.size + 8} height={qr.size + 8} fill="var(--bg-0)" />
              <path d={qr.svgPath} fill="var(--text-primary)" />
            </svg>
          {/if}
          <p class="sealed-code" data-testid="sealed-safety-code">{safetyCode}</p>
          <button type="button" class="btn btn-primary" onclick={() => void decide('verify')}>{t('e2w_verify', 'The codes are the same')}</button>
        </div>
      {/if}
      <p class="sealed-muted">{t('e2w_own_code', 'Code of this browser: {code}', { code: phase.code })}</p>
      <form class="sealed-admit" onsubmit={(event) => { event.preventDefault(); void admit(); }}>
        <label for="sealed-admit-code">{t('e2w_admit', 'Let in another device of yours by its code')}</label>
        <input id="sealed-admit-code" bind:value={admitCode} inputmode="numeric" autocomplete="off" />
        <button type="submit" class="btn btn-secondary" disabled={busy || !admitCode.trim()}>{t('e2w_admit_send', 'Let in')}</button>
      </form>
    </details>
  {/if}
</section>

<style>
  .sealed { display: grid; grid-template-rows: auto minmax(0, 1fr) auto auto; min-height: 0; border-top: 1px solid var(--border-subtle); }
  .sealed-note, .sealed-lock p, .sealed-standing p { margin: 0; color: var(--text-muted); font-size: var(--text-sm-p); }
  .sealed-note, .sealed-lock, .sealed-standing { padding: 14px 16px; display: grid; gap: 8px; justify-items: start; }
  .sealed-trouble { margin: 0 16px; color: var(--danger); font-size: var(--text-sm); }
  .sealed-lines { list-style: none; margin: 0; padding: 12px 16px; overflow: auto; max-height: min(60vh, 560px); display: grid; gap: 10px; align-content: start; }
  .sealed-line p { margin: 2px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .sealed-line.pending { opacity: .65; }
  .sealed-line.failed small { color: var(--danger); }
  .sealed-muted { color: var(--text-muted); font-size: var(--text-sm); }
  .sealed-code { font-family: var(--font-mono, monospace); font-size: var(--text-lg-p); letter-spacing: .08em; overflow-wrap: anywhere; color: var(--text-primary) !important; }
  .sealed-composer { display: flex; gap: 8px; padding: 14px; border-top: 1px solid var(--border-subtle); }
  .sealed-composer textarea { flex: 1; resize: none; min-height: 38px; padding: 10px; border: 1px solid var(--border-subtle); border-radius: var(--radius-control); background: var(--surface-2); color: inherit; font: inherit; }
  .sealed-composer .btn { flex: none; width: auto; }
  .sealed-more { padding: 8px 16px 14px; display: grid; gap: 8px; }
  .sealed-more summary { cursor: pointer; color: var(--text-muted); font-size: var(--text-sm); min-height: 24px; }
  .sealed-safety, .sealed-admit { display: grid; gap: 6px; justify-items: start; }
  .sealed-qr { width: 168px; height: 168px; border: 1px solid var(--border-subtle); border-radius: var(--radius-control); }
  .sealed-admit input { min-height: 36px; padding: 6px 10px; border: 1px solid var(--border-subtle); border-radius: var(--radius-control); background: var(--surface-2); color: inherit; font: inherit; }
  .sealed-verified { color: var(--text-success, var(--success)); font-size: var(--text-sm); }
</style>
