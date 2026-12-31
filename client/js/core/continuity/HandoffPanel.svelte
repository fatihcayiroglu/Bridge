<!-- client/js/core/continuity/HandoffPanel.svelte — "Continue on another device" (D10-17): what this device does now,
     offered to another of the person's own open sessions, which asks there before it does anything. -->
<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { focusTrap } from '../a11y/focusTrap.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { closeExclusivePeers } from '../exclusive-surface.ts';
  import { deviceName, listDevices, offer, offerWords, setClipboard, takeBack, whatIsHere, type Device, type Payload } from './handoff.ts';

  interface SocketLike { on(event: string, fn: (p: unknown) => void): void; off(event: string, fn: (p: unknown) => void): void }

  let visible = $state(false);
  let loading = $state(false);
  let devices = $state<Device[]>([]);
  let clipboard = $state(false);
  let things = $state<Payload[]>([]);
  let link = $state('');
  let clip = $state('');
  let to = $state('');
  let error = $state('');
  let waiting = $state<{ id: string; kind: Payload['kind']; device: string } | null>(null);
  let said = $state('');
  let returnFocus: HTMLElement | null = null;
  let socket: SocketLike | null = null;

  async function load(): Promise<void> {
    loading = true; error = '';
    const got = await listDevices();
    loading = false;
    if ('error' in got) { error = got.error; return; }
    devices = got.devices; clipboard = got.clipboard;
    if (!devices.some((d) => d.id === to)) to = devices.find((d) => d.online)?.id ?? devices[0]?.id ?? '';
  }

  async function send(p: Payload): Promise<void> {
    if (!to) return;
    error = ''; said = '';
    const sent = await offer(to, p);
    if ('error' in sent) { error = sent.error; return; }
    waiting = { id: sent.id, kind: p.kind, device: deviceName(devices.find((d) => d.id === to)?.client) };
    if (p.kind === 'link') link = '';
    if (p.kind === 'clipboard') clip = '';
  }

  async function cancel(): Promise<void> {
    if (!waiting) return;
    await takeBack(waiting.id);
    waiting = null;
  }

  async function toggleClipboard(on: boolean): Promise<void> {
    const problem = await setClipboard(on);
    if (problem) { error = problem; return; }
    clipboard = on;
  }

  /** The other device took it: a call or a game goes on there, so it ends here (D10-17-03…06). */
  function onAccepted(payload: unknown): void {
    const id = (payload as { id?: unknown } | null)?.id;
    if (!waiting || id !== waiting.id) return;
    const kind = waiting.kind;
    said = t('ho_taken_there', undefined, { device: waiting.device });
    waiting = null;
    if (kind === 'call' || kind === 'game') {
      const rtc = BridgeRegistry.get<{ leaveVoice?: () => void }>('rtc');
      if (BridgeRegistry.has('voicePanel:leaveVoice')) BridgeRegistry.call('voicePanel:leaveVoice'); else rtc?.leaveVoice?.();
      things = whatIsHere();
    }
  }
  function onDeclined(payload: unknown): void {
    if (!waiting || (payload as { id?: unknown } | null)?.id !== waiting.id) return;
    error = t('ho_declined_there', 'Öteki cihazda kabul edilmedi.');
    waiting = null;
  }

  function open(): void {
    closeExclusivePeers('handoff');
    returnFocus = document.activeElement as HTMLElement | null;
    things = whatIsHere();
    waiting = null; said = ''; error = ''; link = ''; clip = '';
    visible = true;
    socket = BridgeRegistry.get<SocketLike>('socket');
    socket?.on('handoff:accepted', onAccepted);
    socket?.on('handoff:declined', onDeclined);
    void load();
  }
  function close(restore = true): void {
    if (waiting) void takeBack(waiting.id);
    waiting = null;
    socket?.off('handoff:accepted', onAccepted);
    socket?.off('handoff:declined', onDeclined);
    socket = null;
    visible = false;
    if (restore && returnFocus?.isConnected) queueMicrotask(() => returnFocus?.focus());
    returnFocus = null;
  }

  const label = (p: Payload): string => {
    switch (p.kind) {
      case 'call': return p.camera ? t('ho_send_video', 'Görüntülü görüşmeyi taşı') : t('ho_send_call', 'Sesli görüşmeyi taşı');
      case 'game': return t('ho_send_game', 'Oyunu taşı');
      default: return 'draft' in p && p.draft ? t('ho_send_conversation_draft', 'Bu sohbeti ve yazdığını gönder') : t('ho_send_conversation', 'Bu sohbeti gönder');
    }
  };
  const onLogout = (): void => close(false);

  onMount(() => {
    BridgeRegistry.register('openHandoff', open); BridgeRegistry.register('closeHandoff', close);
    document.addEventListener('bridge:auth-logout', onLogout, { capture: true });
  });
  onDestroy(() => {
    BridgeRegistry.unregister('openHandoff'); BridgeRegistry.unregister('closeHandoff');
    document.removeEventListener('bridge:auth-logout', onLogout, true);
    socket?.off('handoff:accepted', onAccepted); socket?.off('handoff:declined', onDeclined);
  });
</script>

{#if visible}
<div class="ho-overlay" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) close(); }}>
  <div class="ho-panel" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="ho-title" use:focusTrap={{ initialFocus: '.ho-close' }}
    onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}>
    <header>
      <h2 id="ho-title">{t('ho_title', 'Başka cihazda devam et')}</h2>
      <button class="ho-close" type="button" onclick={() => close()} aria-label={t('close')}>✕</button>
    </header>
    <div class="ho-body">
      <p class="ho-muted">{t('ho_hint', 'Yalnız kendi hesabında açık olan cihazlara gider. Öteki cihaz kabul etmeden hiçbir şey olmaz ve teklif bir dakika sonra düşer.')}</p>
      {#if error}<p class="ho-error" role="alert">{error}</p>{/if}
      {#if said}<p class="ho-said" role="status">{said}</p>{/if}
      {#if loading && !devices.length}<p class="ho-muted" role="status">{t('loading')}</p>
      {:else if !devices.length && !error}<p class="ho-muted">{t('ho_no_devices', 'Bu hesapla açık başka bir cihaz yok.')}</p>
      {:else if devices.length}
        <fieldset class="ho-devices">
          <legend>{t('ho_to', 'Hangi cihaza')}</legend>
          {#each devices as d (d.id)}
            <label><input type="radio" name="ho-to" value={d.id} bind:group={to} />{deviceName(d.client)}
              <small>{d.online ? t('ho_online', 'şimdi bağlı') : t('ho_offline', 'şu an bağlı değil; bir dakika içinde bağlanırsa görür')}</small></label>
          {/each}
        </fieldset>

        {#if waiting}
          <p class="ho-waiting" role="status">{t('ho_waiting', undefined, { device: waiting.device, what: offerWords(waiting.kind) })}</p>
          <div class="ho-row"><button type="button" onclick={() => void cancel()}>{t('ho_take_back', 'Geri al')}</button></div>
        {:else}
          <div class="ho-things">
            {#each things as p (p.kind)}<button type="button" class="main" disabled={!to} onclick={() => void send(p)}>{label(p)}</button>{/each}
          </div>
          <form class="ho-row ho-left" onsubmit={(e) => { e.preventDefault(); void send({ kind: 'link', url: link.trim() }); }}>
            <input type="url" bind:value={link} maxlength="2000" placeholder="https://" aria-label={t('ho_link', 'Gönderilecek bağlantı')} />
            <button type="submit" disabled={!to || !link.trim()}>{t('ho_send_link', 'Bağlantıyı gönder')}</button>
          </form>
          <section class="ho-clip" aria-labelledby="ho-clip-title">
            <h3 id="ho-clip-title">{t('ho_clipboard', 'Pano')}</h3>
            <label class="ho-inline"><input type="checkbox" checked={clipboard} onchange={(e) => void toggleClipboard((e.currentTarget as HTMLInputElement).checked)} />
              {t('ho_clipboard_allow', 'Cihazlarım arasında metin göndermeye izin ver')}</label>
            <p class="ho-muted">{t('ho_clipboard_hint', 'Kapalı başlar. Metin yalnız sen gönderdiğinde gider, öteki cihazda kabul edilmeden gösterilmez ve kaydedilmez. Parola ya da kod gönderme.')}</p>
            {#if clipboard}
              <form class="ho-row ho-left" onsubmit={(e) => { e.preventDefault(); void send({ kind: 'clipboard', text: clip }); }}>
                <textarea rows="2" bind:value={clip} maxlength="4000" aria-label={t('ho_clipboard_text', 'Gönderilecek metin')}></textarea>
                <button type="submit" disabled={!to || !clip.trim()}>{t('ho_send_clipboard', 'Metni gönder')}</button>
              </form>
            {/if}
          </section>
        {/if}
      {/if}
    </div>
  </div>
</div>
{/if}

<style>
.ho-overlay{position:fixed;inset:0;z-index:var(--layer-modal);display:grid;place-items:center;padding:24px;background:color-mix(in srgb,var(--bg-0) 82%,transparent)}
.ho-panel{width:min(560px,100%);max-height:calc(min(var(--bridge-visual-viewport-height,100dvh),100dvh) - 48px);display:flex;flex-direction:column;overflow:hidden;color:var(--text-primary);background:var(--bg-2);border:1px solid var(--border-strong);border-radius:var(--radius-modal);box-shadow:var(--shadow-xl)}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;border-bottom:1px solid var(--border)}
h2{margin:0;font-size:var(--text-lg)}
h3{margin:0;font-size:var(--text-md,15px)}
.ho-body{display:grid;gap:12px;padding:16px 18px 20px;overflow:auto}
button,input,textarea{font:inherit;color:var(--text-primary);border:1px solid var(--border);border-radius:var(--radius-control)}
button{min-height:34px;padding:6px 12px;background:var(--bg-3);cursor:pointer}
button:disabled{opacity:.55;cursor:not-allowed}
.main{color:var(--text-on-solid);background:var(--brand-ink);border-color:transparent;font-weight:700}
input[type=url],textarea{flex:1;padding:7px 9px;background:var(--bg-input);min-width:0}
.ho-devices{display:grid;gap:6px;margin:0;padding:10px;border:1px solid var(--border);border-radius:var(--radius-control)}
.ho-devices label{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.ho-devices small,.ho-muted{color:var(--text-muted);font-size:var(--text-sm)}
.ho-muted{margin:0}
.ho-things{display:flex;flex-wrap:wrap;gap:8px}
.ho-row{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
.ho-left{justify-content:flex-start}
.ho-clip{display:grid;gap:6px}
.ho-inline{display:flex;align-items:center;gap:8px}
.ho-waiting,.ho-said{margin:0}
.ho-error{margin:0;padding:9px 11px;color:var(--danger-text);background:var(--danger-bg);border-radius:var(--radius-control)}
@media(max-width:620px){.ho-overlay{padding:0}.ho-panel{max-height:none;height:min(var(--bridge-visual-viewport-height,100dvh),100dvh);border:0;border-radius:0}button{min-height:44px}}
</style>
